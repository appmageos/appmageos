/**
 * What the person (or the Assistant, with a yes) deleted here, until the account has it. Sync deletes only
 * what is named here: a bookmark or page that is just missing in the list, because the storage is full, the
 * list could not be read or another window has an older one, comes back from the other computers.
 */
export class BrowserSyncMarks {
  static STORAGE_KEY = "appmage.browser.sync.deleted";
  /** When sync is off for long, the oldest marks go; what they named would come back. */
  static MOST = { bookmarks: 5000, history: 5000, cleared: 100 };

  constructor(storage) {
    this.storage = storage;
    this.unsaved = null; // the storage did not take them: they hold while the window is open
  }

  read() {
    let saved = this.unsaved;
    try { saved ??= JSON.parse(this.storage.getItem(BrowserSyncMarks.STORAGE_KEY) || "{}"); } catch { /* no marks: nothing is deleted */ }
    const list = value => (Array.isArray(value) ? value : []);
    return { bookmarks: list(saved?.bookmarks), history: list(saved?.history), cleared: list(saved?.cleared) };
  }

  #write(marks) {
    for (const [kind, most] of Object.entries(BrowserSyncMarks.MOST)) marks[kind] = marks[kind].slice(-most);
    try { this.storage.setItem(BrowserSyncMarks.STORAGE_KEY, JSON.stringify(marks)); this.unsaved = null; } catch { this.unsaved = marks; }
  }

  deleted(kind, ids, at = Date.now()) {
    if (!ids.length) return;
    const marks = this.read(), named = new Set(ids);
    marks[kind] = [...marks[kind].filter(mark => !named.has(mark.id)), ...ids.map(id => ({ id, at }))];
    this.#write(marks);
  }

  /** The history from `from` (0: all of it) until now. */
  cleared(from = 0, at = Date.now()) {
    const marks = this.read();
    marks.cleared = [...marks.cleared, { from, at }];
    if (!from) marks.history = [];
    this.#write(marks);
  }

  /** What goes with the next hand-over of this kind. */
  of(kind) {
    const marks = this.read();
    return kind === "history" ? { deleted: marks.history, cleared: marks.cleared } : { deleted: marks.bookmarks };
  }

  /** The account has these; marks made meanwhile stay. */
  settle(kind, { deleted = [], cleared = [] }) {
    if (!deleted.length && !cleared.length) return;
    const marks = this.read(), key = mark => `${mark.id ?? mark.from}@${mark.at}`;
    const done = new Set([...deleted, ...cleared].map(key));
    for (const name of kind === "history" ? ["history", "cleared"] : ["bookmarks"]) marks[name] = marks[name].filter(mark => !done.has(key(mark)));
    this.#write(marks);
  }
}
