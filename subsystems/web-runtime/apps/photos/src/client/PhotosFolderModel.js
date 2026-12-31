// The pictures of one folder and which of them are selected. No page in here: PhotosFolderView draws it, and the
// Assistant's commands change the same object. Behaviour: docs/usage.md, "The folder view".
import { contractError } from "@appmage/app-sdk";

export class PhotosFolderModel {
  constructor() {
    this.open = false;
    this.folderPath = "";
    this.pictures = [];        // { path, name, size, mtime }, in name order
    this.selected = new Set(); // paths
    this.focused = null;       // the one with the outline
    this.anchor = null;        // where a range begins
    this.trashed = [];         // the last deletion: { filePath, trashPath }
    this.listeners = new Set();
  }

  subscribe(listener) { this.listeners.add(listener); return () => this.listeners.delete(listener); }
  notify() { for (const listener of this.listeners) listener(); }

  state() {
    const names = this.pictures.slice(0, 500).map(({ name }) => name);
    return { open: this.open, folderPath: this.folderPath, total: this.pictures.length, names, more: this.pictures.length > names.length,
      focused: this.focused, selectedCount: this.selected.size, selected: this.chosen().slice(0, 500), canRestore: this.trashed.length };
  }

  /** The selected paths, in the order they are shown. */
  chosen() { return this.pictures.filter(({ path }) => this.selected.has(path)).map(({ path }) => path); }
  indexOf(path) { return this.pictures.findIndex((picture) => picture.path === path); }

  /** A new listing. In the same folder the selection stays; the outline goes to the neighbour of a picture that is gone. */
  fill(folderPath, pictures) {
    const same = folderPath === this.folderPath, place = Math.max(0, this.indexOf(this.focused));
    Object.assign(this, { folderPath, pictures });
    const there = new Set(pictures.map(({ path }) => path));
    this.selected = new Set(same ? [...this.selected].filter((path) => there.has(path)) : []);
    if (!same) this.focused = null;
    if (!there.has(this.focused)) this.focused = pictures[same ? Math.min(place, pictures.length - 1) : 0]?.path ?? null;
    if (!there.has(this.anchor)) this.anchor = this.focused;
    this.notify();
  }

  /** A click or a move to `path`. add: Ctrl, only this one changes. range: Shift, everything from the anchor to here. */
  pick(path, { add = false, range = false } = {}) {
    const to = this.indexOf(path);
    if (to === -1) return;
    if (range) {
      const from = Math.max(0, this.indexOf(this.anchor)), [first, last] = from < to ? [from, to] : [to, from];
      this.selected = new Set([...(add ? this.selected : []), ...this.pictures.slice(first, last + 1).map((picture) => picture.path)]);
    } else {
      if (!add) this.selected = new Set([path]);
      else if (!this.selected.delete(path)) this.selected.add(path);
      this.anchor = path;
    }
    this.focused = path;
    this.notify();
  }

  /** The outline goes `by` places on, no further than the ends. */
  move(by, { range = false } = {}) {
    if (!this.pictures.length) return;
    const at = this.indexOf(this.focused), to = Math.max(0, Math.min(this.pictures.length - 1, at === -1 ? 0 : at + by));
    this.pick(this.pictures[to].path, { range });
  }

  /** mode: all, none, only, add or remove. */
  select({ mode, filePaths = [] }) {
    if (["only", "add", "remove"].includes(mode)) {
      if (!filePaths.length) throw contractError("INVALID_COMMAND_INPUT", `filePaths is needed for "${mode}"`);
      const missing = filePaths.find((path) => this.indexOf(path) === -1);
      if (missing) throw contractError("TARGET_NOT_FOUND", `Not in the shown folder: ${missing}`);
    }
    if (mode === "all") this.selected = new Set(this.pictures.map(({ path }) => path));
    else if (mode === "none") this.selected = new Set();
    else if (mode === "remove") for (const path of filePaths) this.selected.delete(path);
    else this.selected = new Set([...(mode === "add" ? this.selected : []), ...filePaths]);
    if (filePaths.length && mode !== "remove") { this.focused = filePaths[0]; this.anchor = filePaths[0]; }
    this.notify();
    return { selectedCount: this.selected.size };
  }
}
