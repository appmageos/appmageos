// The folder view of Photos: the pictures of a folder as small previews, over the stage. Behaviour: docs/usage.md,
// "The folder view". The previews come from the shared service (PictureThumbnails), never from the pictures' own files.
import { PictureThumbnails, contractError, documentReference, fieldOwnsKey, path, requireDocument } from "@appmage/app-sdk";
import { READABLE_EXTENSIONS } from "../PhotoFormats.js";
import { PhotosFolderModel } from "../PhotosFolderModel.js";

export const FOLDER_STYLES = `
  .photos-folder{position:absolute;inset:0;z-index:4;display:flex;flex-direction:column;background:var(--os-surface-0,var(--bs-body-bg));color:var(--os-text-primary,var(--bs-body-color))}
  .photos-folder[hidden],.photos-folder [hidden]{display:none}
  .photos-folder-bar{min-block-size:52px;padding:8px 12px;display:flex;align-items:center;gap:8px;flex-wrap:wrap;border-block-end:1px solid var(--os-border-color,var(--bs-border-color));background:var(--os-surface-1,var(--bs-secondary-bg))}
  .photos-folder-bar strong{min-inline-size:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .photos-folder-count{flex:1;min-inline-size:90px;color:color-mix(in srgb,var(--os-text-primary,var(--bs-body-color)) 68%,transparent);font-size:.75rem;font-variant-numeric:tabular-nums}
  .photos-folder-grid{flex:1;min-block-size:0;overflow-y:auto;padding:12px;display:grid;grid-template-columns:repeat(auto-fill,minmax(140px,1fr));align-content:start;gap:10px;outline:0;user-select:none;-webkit-user-select:none}
  .photos-tile{min-inline-size:0;block-size:158px;padding:6px;display:flex;flex-direction:column;gap:5px;border-radius:var(--os-radius-md);cursor:pointer;content-visibility:auto;contain-intrinsic-size:auto 158px;transition:background var(--os-motion-duration-fast) var(--os-motion-easing-standard)}
  .photos-tile:hover{background:var(--os-hover-bg,rgba(127,127,127,.12))}.photos-tile:active{background:color-mix(in srgb,var(--bs-primary) 14%,transparent)}
  .photos-tile[aria-selected="true"]{background:color-mix(in srgb,var(--bs-primary) 26%,transparent);box-shadow:inset 0 0 0 1px var(--bs-primary)}
  .photos-folder-grid:focus-visible .photos-tile[data-focused="true"]{outline:2px solid var(--bs-primary);outline-offset:-2px}
  .photos-tile-picture{position:relative;flex:1;min-block-size:0;display:grid;place-items:center;font-size:2rem;color:color-mix(in srgb,var(--os-text-primary,var(--bs-body-color)) 45%,transparent)}
  .photos-tile-picture[data-preview="true"]>i{visibility:hidden}.photos-tile-picture>.os-file-preview{position:absolute;inset:0;inline-size:100%;block-size:100%;object-fit:contain}
  .photos-tile-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;text-align:center;font-size:.75rem}
  .photos-folder-empty{flex:1;display:grid;place-items:center;text-align:center;color:color-mix(in srgb,var(--os-text-primary,var(--bs-body-color)) 68%,transparent)}
  @media(prefers-reduced-motion:reduce){.photos-tile{transition:none}}
`;

const MOST_AT_ONCE = 50;
const byName = (x, y) => x.name.localeCompare(y.name, undefined, { numeric: true });

export class PhotosFolderView {
  /** `app` is the Photos component: its rpc, translations, dialogs and tabs. */
  constructor(app) {
    this.app = app;
    this.model = new PhotosFolderModel();
    this.tiles = new Map(); // path -> tile
    this.model.subscribe(() => this.showSelection());
  }

  get log() { return this._log || (this._log = new window.Logger(this.constructor.name)); }
  get isOpen() { return this.model.open; }
  t(text, vars) { return this.app.t(text, vars); }

  build(host) {
    const { app } = this, el = (...how) => app.el(...how);
    this.root = el("section", "photos-folder");
    this.root.hidden = true;
    this.root.setAttribute("aria-label", this.t("Folder"));
    const bar = el("div", "photos-folder-bar");
    this.title = el("strong"); this.title.dataset.i18nSkip = "";
    this.count = el("span", "photos-folder-count");
    this.count.setAttribute("role", "status");
    const icon = (name, picture, run) => app.named(app.button("photos-icon-button", `<i class="bi bi-${picture}"></i>`, run), name);
    this.undoButton = icon("Undo", "arrow-counterclockwise", () => this.undo());
    this.trashButton = icon("Move to Trash", "trash", () => this.trashSelected());
    // label-ok: an element, marked where it is made
    bar.append(this.title, this.count, icon("Choose folder", "folder2-open", () => this.choose()),
      icon("Select all", "check2-square", () => this.model.select({ mode: "all" })),
      icon("Slideshow", "play-btn", () => app.startSlideshow()), this.trashButton, this.undoButton,
      icon("Close folder view", "x-lg", () => this.close()));
    this.grid = el("div", "photos-folder-grid");
    this.grid.tabIndex = 0;
    for (const [name, value] of [["role", "listbox"], ["aria-multiselectable", "true"], ["aria-label", this.t("Pictures")]]) this.grid.setAttribute(name, value);
    this.grid.addEventListener("click", (event) => { if (event.target === this.grid) this.model.select({ mode: "none" }); });
    this.empty = el("div", "photos-folder-empty", this.t("This folder has no pictures."));
    this.empty.hidden = true;
    this.root.append(bar, this.grid, this.empty);
    host.append(this.root);
    this.root.addEventListener("keydown", (event) => this.key(event));
    this.previews = new PictureThumbnails({ rpc: (name, input) => app.rpc(name, input), root: this.grid });
    this._onChange = ({ directoryPath, itemPath }) => {
      if (!this.isOpen || directoryPath !== this.model.folderPath) return;
      if (itemPath) this.previews.forget(itemPath);
      this._late ||= setTimeout(() => { this._late = null; this.refresh().catch((error) => this.log.warn("The folder could not be read again", { code: error?.code })); }, 1000);
    };
    this.socket = app.appClient?.rpcClient?.socket;
    this.socket?.on?.("directory-changed", this._onChange);
  }

  /** The folder to begin with: that of the open picture, otherwise Pictures. */
  async start() { return this.app.currentTab?.path ? path.dirname(this.app.currentTab.path) : this.app.defaultPickerFolder(); }

  async show(folderPath) {
    const folder = folderPath || await this.start();
    const token = (this._showing = {});
    const pictures = await this.list(folder);
    if (this._showing !== token) throw contractError("STALE_TARGET", "Another folder was opened meanwhile");
    const before = this.model.folderPath, known = this.app.currentTab?.path;
    if (before && before !== folder && this.isOpen) this.watch("unwatchDirectory", before);
    if (!this.isOpen || before !== folder) this.watch("watchDirectory", folder);
    this.model.open = true;
    this.root.hidden = false;
    this.fill(folder, pictures);
    if (before !== folder && this.model.indexOf(known) !== -1) this.model.pick(known);
    this.grid.focus?.();
    this.scrollToFocused();
    return { folderPath: folder, total: pictures.length };
  }

  watch(method, directoryPath) { this.app.rpc(`FileManagerRpc.${method}`, { directoryPath }).catch((error) => this.log.debug("The folder is not followed", { code: error?.code })); }

  async list(directoryPath) {
    const listed = await this.app.rpc("FileManagerRpc.listDirectory", { directoryPath });
    return (listed?.files || [])
      .filter((file) => !file.isDir && READABLE_EXTENSIONS.includes(path.extname(file.name).toLowerCase()))
      .map((file) => ({ name: file.name, path: file.path || path.join(directoryPath, file.name), size: file.size, mtime: file.mtime }))
      .sort(byName);
  }

  async refresh() {
    const folder = this.model.folderPath, pictures = await this.list(folder);
    if (this.isOpen && this.model.folderPath === folder) this.fill(folder, pictures);
  }

  close() {
    if (this.isOpen) this.watch("unwatchDirectory", this.model.folderPath);
    this._showing = null;
    this.model.open = false;
    this.root.hidden = true;
    this.previews.clear();
    this.tiles.clear();
    this.grid.replaceChildren();
    this.model.notify();
    this.app.stage?.focus?.();
    return { open: false };
  }

  fill(folder, pictures) {
    const { app } = this, keep = this.grid.scrollTop;
    this.previews.clear();
    this.tiles.clear();
    const tiles = pictures.map((picture, index) => {
      const tile = app.el("div", "photos-tile"), holder = app.el("div", "photos-tile-picture");
      tile.id = `photos-tile-${index}`;
      tile.setAttribute("role", "option");
      tile.title = picture.name;
      holder.append(app.el("i", "bi bi-image"));
      tile.append(holder, app.el("span", "photos-tile-name", { name: picture.name })); // as text: a name is not markup
      tile.addEventListener("click", (event) => { this.model.pick(picture.path, { add: event.ctrlKey || event.metaKey, range: event.shiftKey }); this.grid.focus?.(); });
      tile.addEventListener("dblclick", () => this.act(() => this.open(picture.path), "The picture could not be opened."));
      this.tiles.set(picture.path, tile);
      return { tile, holder, picture };
    });
    this.grid.replaceChildren(...tiles.map(({ tile }) => tile));
    for (const { holder, picture } of tiles) this.previews.watch(holder, picture);
    this.grid.scrollTop = keep;
    this.grid.hidden = !pictures.length;
    this.empty.hidden = Boolean(pictures.length);
    this.title.textContent = path.basename(folder) || folder;
    this.title.title = folder;
    this.model.fill(folder, pictures);
  }

  /** Only the tiles that changed are touched, so that moving through thousands stays quick. */
  showSelection() {
    if (!this.grid) return;
    const { model } = this;
    for (const [file, tile] of this.tiles) {
      const selected = String(model.selected.has(file)), focused = String(model.focused === file);
      if (tile.dataset.selected !== selected) { tile.dataset.selected = selected; tile.setAttribute("aria-selected", selected); }
      if (tile.dataset.focused !== focused) tile.dataset.focused = focused;
    }
    const outlined = this.tiles.get(model.focused);
    if (outlined) this.grid.setAttribute("aria-activedescendant", outlined.id); else this.grid.removeAttribute("aria-activedescendant");
    const { size } = model.selected;
    this.count.textContent = size ? this.t("{count} of {total} selected", { count: size, total: model.pictures.length }) : this.t("Pictures: {count}", { count: model.pictures.length });
    this.trashButton.disabled = !size;
    this.undoButton.disabled = !model.trashed.length;
  }

  scrollToFocused() { this.tiles.get(this.model.focused)?.scrollIntoView?.({ block: "nearest" }); }

  /** How many tiles stand in a row now. */
  columns() {
    const tiles = [...this.tiles.values()], top = tiles[0]?.offsetTop;
    const next = tiles.findIndex((tile) => tile.offsetTop !== top);
    return Math.max(1, next === -1 ? tiles.length : next);
  }

  /** fromPage: the key was pressed while nothing in here had the focus. */
  key(event, { fromPage = false } = {}) {
    if (fieldOwnsKey(event)) return;
    const { model } = this, control = event.ctrlKey || event.metaKey, on = this.app.rightToLeft ? -1 : 1, name = event.key;
    // Enter and Space on a button of the bar press that button.
    const onButton = Boolean(event.target?.closest?.("button")), inGrid = !onButton && (fromPage || this.root.contains?.(event.target) !== false);
    const move = (by) => () => { model.move(by, { range: event.shiftKey }); this.scrollToFocused(); };
    const run = control
      ? { a: () => model.select({ mode: "all" }), z: () => this.undo() }[name.toLowerCase()]
      : { Escape: () => (model.selected.size ? model.select({ mode: "none" }) : this.close()), Delete: () => this.trashSelected(),
        ...(inGrid ? { ArrowRight: move(on), ArrowLeft: move(-on), ArrowDown: move(this.columns()), ArrowUp: move(-this.columns()), Home: move(-Infinity), End: move(Infinity),
          " ": () => model.focused && model.pick(model.focused, { add: true }), Enter: () => model.focused && this.act(() => this.open(model.focused), "The picture could not be opened.") } : {}) }[name];
    if (onButton && ["Enter", " "].includes(name)) { event.stopPropagation(); return; }
    if (!run || event.altKey) return;
    event.preventDefault();
    event.stopPropagation(); // the stage's keys mean the picture below
    run();
  }

  async open(filePath) {
    if (this.model.indexOf(filePath) === -1) throw contractError("TARGET_NOT_FOUND", "The picture is not in the shown folder");
    const { app } = this, before = app.currentTab, known = app.documentTabs.some((tab) => tab.path === filePath);
    const opened = await app.loadFile(filePath, { interactive: false });
    await app.editorReady;
    // An empty or unchanged tab gives its place to the new picture, as with the arrow keys.
    if (!known && opened && before && before !== opened && !before.dirty && app.currentTab === opened) await app._replaceTab(before, opened);
    this.close();
    return { filePath, shown: Boolean(app.source) };
  }

  async choose() {
    const folder = await this.app.showFileSelectorDialog("open-folder", [], { title: this.t("Choose folder") });
    if (folder) await this.act(() => this.show(folder), "The folder could not be opened.");
  }

  /** What a person started: a failure is told in plain words. */
  async act(run, failed) {
    try { return await run(); }
    catch (error) {
      if (error?.code === "STALE_TARGET") return null;
      this.log.warn(failed, { code: error?.code, message: error?.message });
      this.app.appClient?.notifier?.toast?.(this.t(failed), { type: "warning" });
      return null;
    }
  }

  // ---- the Trash --------------------------------------------------------------------------------

  async trashSelected() {
    const filePaths = this.model.chosen();
    if (!filePaths.length) return;
    const unsaved = this.app.documentTabs.filter((tab) => tab.dirty && filePaths.includes(tab.path));
    const documents = unsaved.map((tab) => documentReference(this.app, tab));
    if (unsaved.length && !(await this.app.destructiveDialog(this.t("“{name}” has unsaved changes. They are lost when you move it to the Trash.", { name: unsaved.map((tab) => tab.title).join(", ") }), { title: this.t("Move to Trash"), labels: { primary: this.t("Move to Trash"), secondary: this.t("Cancel") } }))) return;
    const changed = documents.find((document) => { try { requireDocument(this.app, document); return false; } catch { return true; } });
    if (changed) { await this.app._alert(this.t("“{name}” was changed or closed while the question was open. Nothing was done.", { name: changed.name })); return; }
    const done = await this.act(() => this.trash({ filePaths, discardChanges: unsaved.length > 0, documents }), "The pictures could not be moved to the Trash.");
    if (!done) return;
    const [text, type] = done.failed.length
      ? [this.t("{count} of {total} pictures could not be moved to the Trash.", { count: done.failed.length, total: filePaths.length }), "warning"]
      : [this.t("Moved to the Trash. Press Ctrl+Z to take it back."), "success"];
    this.app.appClient?.notifier?.toast?.(text, { type });
    this.grid.focus?.();
  }

  /** Moves pictures of the shown folder to the Trash; one that fails stays, and is named in the answer. */
  async trash({ filePaths, discardChanges = false, documents = [] }) {
    const { app, model } = this, wanted = [...new Set(filePaths)];
    const missing = wanted.find((file) => model.indexOf(file) === -1);
    if (missing) throw contractError("TARGET_NOT_FOUND", `Not in the shown folder: ${missing}`);
    const { trash } = await app.rpc("FileManagerRpc.getUserDirectories", {});
    const tabs = app.documentTabs.filter((tab) => wanted.includes(tab.path)), unsaved = tabs.filter((tab) => tab.dirty);
    if (!discardChanges && unsaved.length) throw contractError("UNSAVED_CHANGES", "A picture has unsaved changes; save it or pass discardChanges: true");
    for (const tab of unsaved) requireDocument(app, documents.find((document) => document.tabId === String(tab.id)));
    const marks = new Map(tabs.map((tab) => [tab, app.documentMark(tab)]));
    const gone = [], failed = [];
    let broken = null;
    for (let at = 0; at < wanted.length; at += MOST_AT_ONCE) {
      const paths = wanted.slice(at, at + MOST_AT_ONCE);
      let results = [];
      try { if (!broken) results = (await app.rpc("FileManagerRpc.trashPaths", { paths })).results || []; }
      catch (error) { broken = error; } // what went before is done and can be taken back
      for (const [index, filePath] of paths.entries()) {
        const result = results[index];
        if (result?.trashed) gone.push({ filePath, trashPath: trash && result.trashName ? path.join(trash, result.trashName) : null }); else failed.push(filePath);
      }
    }
    if (!gone.length) throw contractError("TRASH_FAILED", "No picture could be moved to the Trash");
    model.trashed = gone.filter((item) => item.trashPath);
    this.trashing = true; // the tab that takes the closed one's place doesn't end the view
    try { for (const tab of tabs) if (gone.some((item) => item.filePath === tab.path) && app.documentMark(tab) === marks.get(tab)) await app.closeWithoutAsking(tab); }   // one edited since stays open
    finally { this.trashing = false; }
    this.fill(model.folderPath, model.pictures.filter((picture) => !gone.some((item) => item.filePath === picture.path)));
    return { trashed: gone.map((item) => item.filePath), failed };
  }

  async undo() {
    if (!this.model.trashed.length) return;
    const done = await this.act(() => this.restore(), "The pictures could not be taken back from the Trash.");
    if (done?.failed.length) this.app.appClient?.notifier?.toast?.(this.t("Could not be taken back: {count}. They are still in the Trash.", { count: done.failed.length }), { type: "warning" });
    this.grid.focus?.();
  }

  /** Takes the last deletion back to where it was; what can't go back stays in the Trash and can be tried again. */
  async restore() {
    const { model } = this, items = model.trashed;
    if (!items.length) throw contractError("NOTHING_TO_RESTORE", "Nothing was moved to the Trash from here");
    const back = [], failed = [];
    for (let at = 0; at < items.length; at += MOST_AT_ONCE) {
      const part = items.slice(at, at + MOST_AT_ONCE);
      const results = (await this.app.rpc("FileManagerRpc.restorePaths", { paths: part.map((item) => item.trashPath), onConflict: "refuse" }).catch((error) => { this.log.warn("Taking back failed", { code: error?.code }); return null; }))?.results || [];
      part.forEach((item, index) => (results[index]?.restored ? back : failed).push(item));
    }
    model.trashed = failed;
    if (!back.length) { model.notify(); throw contractError("RESTORE_FAILED", "No picture could be taken back from the Trash"); }
    if (this.isOpen) {
      await this.refresh();
      const there = back.map((item) => item.filePath).filter((file) => model.indexOf(file) !== -1);
      if (there.length) model.select({ mode: "only", filePaths: there });
    }
    model.notify();
    return { restored: back.map((item) => item.filePath), failed: failed.map((item) => item.filePath) };
  }

  destroy() {
    clearTimeout(this._late);
    this.socket?.off?.("directory-changed", this._onChange);
    if (this.isOpen) this.watch("unwatchDirectory", this.model.folderPath);
    this.previews?.destroy();
    this.model.listeners.clear();
  }
}
