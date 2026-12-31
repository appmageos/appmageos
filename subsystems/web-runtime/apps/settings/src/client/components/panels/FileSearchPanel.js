import { escapeHtml } from "@appmage/app-sdk";
// Settings > File search -- the always-current file name index behind launcher search
// and the Assistant's "find" / "files named". On/off and hidden files are the settings
// file-index.enabled / file-index.showHidden; folders and rebuild go through FileIndexRpc, so
// people and agents change the same state.
const STYLE_ID = "settings-file-search-style";
const STYLES = `
  .fsp { display: flex; flex-direction: column; gap: 14px; }
  .fsp-card { border: 1px solid var(--os-border-color, rgba(127,127,127,.25)); border-radius: var(--os-card-radius); padding: 14px 16px;
    background: var(--os-surface-1, transparent); display: flex; flex-direction: column; gap: 10px; }
  .fsp-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
  .fsp-row-info { display: flex; flex-direction: column; gap: 2px; min-inline-size: 0; flex: 1 1 260px; }
  .fsp-label { font-weight: 600; font-size: var(--os-text-sm); }
  .fsp-desc { font-size: var(--os-text-xs); color: var(--os-text-secondary, var(--bs-secondary-color)); }
  .fsp-status { display: flex; align-items: center; gap: 8px; font-size: var(--os-text-sm); flex-wrap: wrap; }
  .fsp-dot { inline-size: 8px; block-size: 8px; border-radius: 50%; background: var(--os-success, #22c55e); flex: none; }
  .fsp-dot[data-state="building"] { background: var(--os-warning, #f59e0b); animation: fsp-pulse 1s ease-in-out infinite; }
  .fsp-dot[data-state="off"] { background: var(--os-text-secondary, #888); }
  .fsp-dot[data-state="degraded"], .fsp-dot[data-state="stopped"] { background: var(--os-danger, #ef4444); }
  .fsp-warning { font-size: var(--os-text-xs); color: var(--os-danger, #ef4444); }
  @keyframes fsp-pulse { 50% { opacity: .35; } }
  .fsp-list { display: flex; flex-direction: column; gap: 6px; }
  .fsp-folder { display: flex; align-items: center; gap: 10px; padding: 8px 10px; border-radius: var(--os-radius-sm);
    background: var(--os-surface-2, rgba(127,127,127,.08)); transition: background var(--os-motion-duration-fast) var(--os-motion-easing-standard), transform var(--os-motion-duration-fast) var(--os-motion-easing-standard); }
  .fsp-folder:hover { background: var(--os-surface-3, rgba(127,127,127,.16)); }
  .fsp-folder i.bi-folder-fill { color: var(--os-warning); flex: none; }
  .fsp-path { flex: 1; min-inline-size: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: var(--os-text-sm); }
  .fsp-empty { font-size: var(--os-text-xs); color: var(--os-text-secondary, var(--bs-secondary-color)); padding: 4px 2px; }
  .fsp-btn { display: inline-flex; align-items: center; gap: 6px; border: 1px solid var(--os-border-color, rgba(127,127,127,.3));
    background: var(--os-surface-2, transparent); color: inherit; border-radius: var(--os-button-radius); padding: 6px 12px; font-size: var(--os-text-xs); cursor: pointer;
    transition: background var(--os-motion-duration-fast) var(--os-motion-easing-standard), transform var(--os-motion-duration-fast) var(--os-motion-easing-standard), border-color var(--os-motion-duration-fast) var(--os-motion-easing-standard); }
  .fsp-btn:hover:not([disabled]) { background: var(--os-surface-3, rgba(127,127,127,.18)); border-color: var(--os-accent-default, #3b82f6); }
  .fsp-btn:active:not([disabled]) { transform: scale(.96); }
  .fsp-btn[disabled] { opacity: .5; cursor: default; }
  .fsp-icon-btn { padding: 4px 8px; }
  .fsp-icon-btn:hover:not([disabled]) { border-color: var(--os-danger, #ef4444); color: var(--os-danger, #ef4444); }
  .fsp-disabled .fsp-folders { opacity: .55; pointer-events: none; }
  @media (max-width: 520px) { .fsp-card { padding: 12px; } .fsp-row { align-items: flex-start; } }
`;

export default class FileSearchPanel {
  static id = "file-index";
  static label = "File Search";
  static icon = "bi bi-binoculars-fill";
  static position = 152;
  static adminOnly = false;
  static immediate = true;

  get log() {
    return this.shell?.log || (this._log ||= new window.Logger("FileSearchPanel"));
  }

  t(key, replacements) {
    if (this.shell?.t) return this.shell.t(key, replacements);
    return window.translationManager?.t ? window.translationManager.t(key, replacements) : key;
  }

  async render(shell, container) {
    this.shell = shell;
    this.container = container;
    if (!document.getElementById(STYLE_ID)) {
      const style = document.createElement("style");
      style.id = STYLE_ID;
      style.textContent = STYLES;
      document.head.appendChild(style);
    }
    // Not caught: without it the page would show switches that are not what is set.
    const s = this.status = await shell.rpc("FileIndexRpc.getStatus");
    const esc = (v) => shell.escapeHtml(String(v ?? ""));
    const folderRow = (list, folder) => `
      <div class="fsp-folder" data-folder-row data-list="${list}" data-path="${esc(folder)}">
        <i class="bi bi-folder-fill"></i><span class="fsp-path" title="${esc(folder)}">${esc(folder)}</span>
        <button class="fsp-btn fsp-icon-btn" data-remove-folder title="${esc(this.t("Remove"))}" aria-label="${esc(this.t("Remove"))}"><i class="bi bi-x-lg"></i></button>
      </div>`;
    container.innerHTML = `
      <div class="fsp ${s.enabled ? "" : "fsp-disabled"}" data-file-search-panel>
        <section class="fsp-card">
          <div class="fsp-row">
            <div class="fsp-row-info">
              <span class="fsp-label">${this.t("Find files by name instantly")}</span>
              <span class="fsp-desc">${this.t("Keeps a list of the file and folder names in your home folder (never their contents) so the launcher and the Assistant find them as you type. It updates the moment something is saved, renamed or deleted.")}</span>
            </div>
            <label class="settings-switch" title="${esc(this.t("File search index"))}">
              <input type="checkbox" id="file-index-enabled" ${s.enabled ? "checked" : ""}><span></span>
            </label>
          </div>
          <div class="fsp-status" data-file-index-status>${this.statusLine(s)}</div>
          <div class="fsp-row">
            <span class="fsp-desc">${this.t("Rebuilding reads every folder again; only needed if a file seems to be missing.")}</span>
            <button class="fsp-btn" id="file-index-rebuild" ${s.enabled ? "" : "disabled"}><i class="bi bi-arrow-repeat"></i>${this.t("Rebuild index")}</button>
          </div>
        </section>
        <section class="fsp-card fsp-folders">
          <div class="fsp-row">
            <div class="fsp-row-info">
              <span class="fsp-label">${this.t("Included folders")}</span>
              <span class="fsp-desc">${this.t("With none listed, your whole home folder is included.")}</span>
            </div>
            <button class="fsp-btn" data-add-folder="included"><i class="bi bi-plus-lg"></i>${this.t("Add folder")}</button>
          </div>
          <div class="fsp-list">${s.includedFolders.length ? s.includedFolders.map((f) => folderRow("included", f)).join("") : `<div class="fsp-empty">${this.t("Home folder")}</div>`}</div>
        </section>
        <section class="fsp-card fsp-folders">
          <div class="fsp-row">
            <div class="fsp-row-info">
              <span class="fsp-label">${this.t("Excluded folders")}</span>
              <span class="fsp-desc">${this.t("Never listed. Private places (keys, passwords, browser profiles), caches, build folders and cloud drives are always left out, and so is any folder holding a file named .noindex.")}</span>
            </div>
            <button class="fsp-btn" data-add-folder="excluded"><i class="bi bi-plus-lg"></i>${this.t("Add folder")}</button>
          </div>
          <div class="fsp-list">${s.excludedFolders.length ? s.excludedFolders.map((f) => folderRow("excluded", f)).join("") : `<div class="fsp-empty">${this.t("None")}</div>`}</div>
          <div class="fsp-row">
            <div class="fsp-row-info">
              <span class="fsp-label">${this.t("Include hidden files")}</span>
              <span class="fsp-desc">${this.t("Names starting with a dot. Private places stay out either way.")}</span>
            </div>
            <label class="settings-switch"><input type="checkbox" id="file-index-hidden" ${s.showHidden ? "checked" : ""}><span></span></label>
          </div>
        </section>
        <section class="fsp-card" data-recent-files>
          <div class="fsp-row">
            <div class="fsp-row-info">
              <span class="fsp-label">${this.t("Recent files")}</span>
              <span class="fsp-desc">${this.t("Remembers the files you open and shows them in the start menu's Recommended list (in styles that have one). Hidden files, keys and passwords are never shown. Off: nothing is remembered or shown.")}</span>
            </div>
            <label class="settings-switch" title="${esc(this.t("Recent files"))}"><input type="checkbox" id="file-index-recent" ${s.recentFiles !== false ? "checked" : ""}><span></span></label>
          </div>
          <div class="fsp-row">
            <span class="fsp-desc">${this.t("Clearing forgets every file opened so far. The files themselves are not touched.")}</span>
            <button class="fsp-btn" id="file-index-clear-recent"><i class="bi bi-eraser"></i>${this.t("Clear history")}</button>
          </div>
        </section>
      </div>`;
    if (s.building) this.watchBuild();
  }

  statusLine(s) {
    if (!s.enabled) return `<span class="fsp-dot" data-state="off"></span>${this.t("Off. Searches look through folders directly, which is slower.")}`;
    if (!s.running) return `<span class="fsp-dot" data-state="stopped"></span>${this.t("The index is not running.")}`;
    if (s.building) return `<span class="fsp-dot" data-state="building"></span>${escapeHtml(this.t("Reading folders… {count} names so far", { count: (s.entries || 0).toLocaleString() }))}`;
    const when = s.lastUpdate ? new Date(s.lastUpdate).toLocaleString() : "";
    const line = `<span class="fsp-dot" data-state="${s.degraded ? "degraded" : "ready"}"></span>${escapeHtml(this.t("{count} files and folders indexed", { count: (s.entries || 0).toLocaleString() }))}${when ? ` · ${this.t("last change {when}", { when })}` : ""}`;
    return s.degraded ? `${line}<span class="fsp-warning">${this.t("Some folders are not updated live (the system's folder-watch limit was reached).")}</span>` : line;
  }

  /** While the first read runs, the status line follows it (stops when done or the panel goes). */
  watchBuild() {
    clearTimeout(this._buildTimer);
    this._buildTimer = setTimeout(async () => {
      const line = this.container?.querySelector("[data-file-index-status]");
      if (!line?.isConnected) return;
      this.status = await this.shell.rpc("FileIndexRpc.getStatus").catch(() => this.status);
      line.innerHTML = this.statusLine(this.status || {});
      if (this.status?.building) this.watchBuild();
    }, 1000);
  }

  async bindEvents(shell, container) {
    const run = async (button, work, done, failure = "Could not save that change.") => {
      if (button) button.disabled = true;
      try {
        const result = await work();
        if (result?.ok === false) throw Object.assign(new Error(result.error || "Refused"), { code: result.code });
        if (done) shell.showStatus?.(this.t(done), "success");
        await shell.refreshActivePanel?.(shell.element || shell.container || document);
      } catch (err) {
        this.log.warn("File search setting failed", { error: err?.message });
        const unusable = ["NOT_A_FOLDER", "INVALID_PATH"].includes(err?.code);
        shell.showStatus?.(this.t(unusable ? "This folder can't be used. Choose another one." : failure), "error");
        if (button) button.disabled = false;
      }
    };
    const setSetting = (key, value) => shell.rpc("OSConfigurationRpc.setSetting", { group: "file-index", key, value });
    container.querySelector("#file-index-enabled")?.addEventListener("change", (e) => run(null, () => setSetting("enabled", e.target.checked)));
    container.querySelector("#file-index-hidden")?.addEventListener("change", (e) => run(null, () => setSetting("showHidden", e.target.checked)));
    // Recent files (the start menu's Recommended) and its history.
    container.querySelector("#file-index-recent")?.addEventListener("change", (e) => run(null, () => setSetting("recentFiles", e.target.checked)));
    const clearRecent = container.querySelector("#file-index-clear-recent");
    clearRecent?.addEventListener("click", () => run(clearRecent, () => shell.rpc("LauncherRpc.clearRecentFiles"), "Recent files cleared", "The history was not cleared. Try again."));
    const rebuild = container.querySelector("#file-index-rebuild");
    rebuild?.addEventListener("click", () => run(rebuild, () => shell.rpc("FileIndexRpc.rebuild"), "Rebuilding the file index", "The index could not be rebuilt. Try again."));
    container.querySelectorAll("[data-add-folder]").forEach((button) => button.addEventListener("click", () => run(button, async () => {
      const folder = await this.pickFolder(shell, button.dataset.addFolder);
      if (folder) return shell.rpc("FileIndexRpc.addFolder", { list: button.dataset.addFolder, path: folder });
    })));
    container.querySelectorAll("[data-remove-folder]").forEach((button) => button.addEventListener("click", () => {
      const row = button.closest("[data-folder-row]");
      run(button, () => shell.rpc("FileIndexRpc.removeFolder", { list: row.dataset.list, path: row.dataset.path }));
    }));
  }

  /** Changes apply immediately (immediate panel); nothing is held back for Apply. */
  async save() {
    return true;
  }

  /** The system folder picker (resource_picker, open-folder), as other Settings panels use it. */
  async pickFolder(shell, list) {
    const requestId = crypto.randomUUID();
    const socket = shell.appClient?.rpcClient?.socket || shell.appClient?.socket;
    if (!socket?.on) {
      return window.AppMageDialog?.prompt?.(this.t("Folder path"), { title: this.t("Add folder"), defaultValue: "~/" }) || null;
    }
    const result = new Promise((resolve) => {
      const onResult = (event) => {
        if (event?.requestId !== requestId) return;
        socket.off("transient-surface-result", onResult);
        resolve(event.action === "confirm" ? (event.payload?.path || event.payload?.paths?.[0] || null) : null);
      };
      socket.on("transient-surface-result", onResult);
    });
    await shell.rpc("DesktopWindowRpc.openTransientSurface", {
      requestId, component: "resource_picker", lane: "modal",
      source: { appId: "org.appmage.Settings", windowInstanceId: "singleton-org.appmage.Settings", coordinateSpace: "window" },
      anchor: { x: 0, y: 0, width: 0, height: 0 }, placement: "center",
      behavior: { keyboard: "exclusive", dismissOnEscape: true, dismissOnOutsideClick: false, dismissOnFocusLoss: false },
      props: { kind: "file", mode: "open-folder", path: "~", title: list === "excluded" ? this.t("Folder to leave out of file search") : this.t("Folder to include in file search") },
      deadlineMs: 300000,
    });
    return result;
  }
}
