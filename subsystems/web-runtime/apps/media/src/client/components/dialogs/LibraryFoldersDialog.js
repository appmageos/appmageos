import { escapeMediaText as esc } from "../../MediaSearch.js";

/** The folders whose music and videos the library shows (docs/usage.md, "Your library"). Files are never touched. */
export class LibraryFoldersDialog {
  t(key, values) { return globalThis.translationManager?.t(key, values) ?? key; }

  constructor({ workspaceState, workspaceController, appClient }) {
    this.state = workspaceState;
    this.workspace = workspaceController;
    this.appClient = appClient;
    this.folders = [];
    this.element = document.createElement("div");
    this.element.className = "media-modal-backdrop";
    this.element.innerHTML = `
      <div class="media-modal-box" role="dialog" aria-modal="true" aria-label="${esc(this.t("Library Folders"))}">
        <div class="media-modal-header">
          <h3 class="media-modal-title"><i class="bi bi-folder2" aria-hidden="true"></i> ${esc(this.t("Library Folders"))}</h3>
          <button type="button" class="media-btn-icon media-modal-close" title="${esc(this.t("Close"))}" aria-label="${esc(this.t("Close"))}"><i class="bi bi-x-lg"></i></button>
        </div>
        <div class="media-modal-body">
          <p>${esc(this.t("Media shows the music and videos in these folders. Removing one leaves its files where they are."))}</p>
          <ul class="media-folder-list"></ul>
          <p class="media-folder-status" role="status"></p>
        </div>
        <div class="media-modal-footer">
          <button type="button" class="media-btn media-btn-primary media-folder-add"><i class="bi bi-plus-lg" aria-hidden="true"></i><span>${esc(this.t("Add Folder..."))}</span></button>
        </div>
      </div>`;
    this.element.addEventListener("click", event => {
      if (event.target.closest(".media-modal-close")) this.state.closeModal();
      else if (event.target.closest(".media-folder-add")) this.add();
      else if (event.target.closest(".media-folder-remove")) this.remove(this.folders[Number(event.target.closest(".media-folder-remove").dataset.index)]?.path);
    });
    this.element.addEventListener("keydown", event => { if (event.key === "Escape") { event.stopPropagation(); this.state.closeModal(); } });
    this.ready = this.load();
  }

  say(text) { this.element.querySelector(".media-folder-status").textContent = text; }

  async load() {
    try { this.folders = await this.appClient.rpc("MediaRpc.getLibraryFolders", {}) || []; }
    catch { this.say(this.t("The folders could not be loaded. Close this and try again.")); return; }
    this.element.querySelector(".media-folder-list").innerHTML = this.folders.map((folder, index) => `
      <li>
        <span class="media-folder-path" title="${esc(folder.path)}">${esc(folder.path)}</span>
        <span class="media-folder-count">${esc(this.t("{count} files", { count: Number(folder.item_count) || 0 }))}</span>
        <button type="button" class="media-btn media-btn-ghost media-folder-remove" data-index="${index}" aria-label="${esc(this.t("Remove {name} from the library", { name: folder.path }))}"><span>${esc(this.t("Remove"))}</span></button>
      </li>`).join("");
    if (!this.folders.length) this.say(this.t("No folders. Add one to fill your library."));
  }

  /** One change at a time; the list and the library view follow. */
  async change(work, { done, failed }) {
    if (this.busy) return;
    this.busy = true;
    try { await work(); this.say(this.t(done)); await this.load(); }
    catch { this.say(this.t(failed)); }
    finally { this.busy = false; }
  }

  async add() {
    const path = await this.workspace.chooseFolder?.();
    if (!path) return;
    await this.change(async () => {
      await this.appClient.rpc("MediaRpc.addLibraryFolder", { path });
      this.say(this.t("Looking for music and videos..."));
      await this.workspace.scanLibrary();
    }, { done: "The folder is in your library.", failed: "The folder could not be added. Check that it is still there, then try again." });
  }

  async remove(path) {
    if (!path) return;
    await this.change(async () => {
      await this.appClient.rpc("MediaRpc.removeLibraryFolder", { path });
      await this.workspace.refreshView?.();
    }, { done: "The folder is no longer in your library. Its files are still there.", failed: "The folder could not be removed. Try again." });
  }
}
