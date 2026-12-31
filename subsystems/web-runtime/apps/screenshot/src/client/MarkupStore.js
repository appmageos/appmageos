// MarkupStore -- unsaved markup, kept so a crash, a logout or a closed overlay does not lose it. Only the
// shapes are kept (a few KB), under the screenshot's path; the picture itself is in its file.
const KEY = "appmage-screenshot-markup";
const MAX_PICTURES = 10;

export class MarkupStore {
  constructor(storage) { this.storage = storage; }

  /** One attempt at the browser's storage; markup in the editor never depends on it. */
  use(work, fallback) {
    try { return work(this.storage || globalThis.localStorage); } catch { return fallback; }
  }

  all() { return this.use((storage) => { const list = JSON.parse(storage.getItem(KEY) || "[]"); return Array.isArray(list) ? list : []; }, []); }

  /** The shapes kept for this picture; none when the picture at that path has another size now. */
  read(path, { width, height }) {
    const entry = this.all().find((item) => item?.path === path);
    return entry && entry.width === width && entry.height === height && Array.isArray(entry.items) ? entry.items : [];
  }

  /** False when the storage did not take it: the markup is then only in the editor. */
  keep(path, { width, height }, items) {
    if (!path) return false;
    const others = this.all().filter((item) => item?.path !== path).slice(0, MAX_PICTURES - 1);
    return this.use((storage) => { storage.setItem(KEY, JSON.stringify([{ path, width, height, items }, ...others])); return true; }, false);
  }

  drop(path) {
    const list = this.all(), rest = list.filter((item) => item?.path !== path);
    if (rest.length !== list.length) this.use((storage) => storage.setItem(KEY, JSON.stringify(rest)));
  }
}
