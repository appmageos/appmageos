/**
 * The folders that are open in the tree view. The browser keeps one flat list of rows, in the order they are shown: a file
 * from an open folder is a copy of its listing entry with `treeDepth` (1 and more) and `treeParent`.
 */
export class FolderTree {
  /** `list(path)` answers a folder's entries; `changed()` draws again; `failed(path, error)` tells the person. */
  constructor({ list, changed, failed }) {
    Object.assign(this, { list, changed, failed });
    this.folder = null;      // the shown folder these belong to
    this.open = new Map();   // folder path -> its entries, as last listed
    this.asking = new Map(); // folder path -> the newest question, so an older or cancelled answer is dropped
  }

  isOpen(path) { return this.open.has(path); }

  /** Another folder is shown: nothing in it is open yet. The same one again: what is open is read again. */
  shown(folder) {
    if (this.folder !== folder) { this.folder = folder; this.open.clear(); this.asking.clear(); return; }
    for (const path of [...this.open.keys()]) void this.read(path, { again: true });
  }

  async set(path, wanted) {
    if (wanted) return this.isOpen(path) || this.read(path);
    this.asking.delete(path);
    if (this.open.delete(path)) this.changed();
    return true;
  }

  async read(path, { again = false } = {}) {
    const question = Symbol(path);
    this.asking.set(path, question);
    let entries = null, error = null;
    try { entries = await this.list(path); } catch (caught) { error = caught; }
    if (this.asking.get(path) !== question) return false; // closed, asked again, or another folder is shown
    this.asking.delete(path);
    if (entries) this.open.set(path, entries); else this.open.delete(path);
    this.changed();
    if (error && !again) this.failed(path, error);
    return Boolean(entries);
  }

  /** The rows: the shown folder's own `items`, each open folder followed by what is in it. `sort` orders one folder. */
  rows(items, sort) {
    const seen = new Set(items.map(item => item.path)), rows = [];
    const add = (level, depth, parent) => {
      for (const item of sort(level)) {
        if (depth) { if (seen.has(item.path)) continue; seen.add(item.path); }
        rows.push(depth ? { ...item, treeDepth: depth, treeParent: parent } : item);
        if (item.isDir && this.open.has(item.path)) add([...this.open.get(item.path)], depth + 1, item.path);
      }
    };
    add(items, 0, null);
    return rows;
  }
}

/** What belongs to the shown folder itself, without the rows of open folders. */
export const ownItems = items => (items || []).filter(item => !item.treeDepth);

/** The chosen paths without those inside another chosen folder: that folder takes them along. */
export function outermost(items, chosen) {
  const parents = new Map((items || []).filter(item => item.treeDepth).map(item => [item.path, item.treeParent]));
  const covered = path => { for (let at = parents.get(path); at; at = parents.get(at)) if (chosen.has(at)) return true; return false; };
  return new Set([...chosen].filter(path => !covered(path)));
}
