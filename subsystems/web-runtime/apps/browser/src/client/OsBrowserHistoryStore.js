/**
 * Owns browsing history: persistence, recording visits, search/suggestion
 * matching, and clearing -- its own class (not more state bolted onto
 * OsBrowserApp), same pattern as OsBrowserSettingsStore.
 *
 * Modeled on the real fields Epiphany's own history service tracks per URL
 * (lib/history/ephy-history-types.h: url, title, visit_count, last visit
 * time) rather than Epiphany's full SQLite three-table schema (urls/hosts/
 * visits) -- that level of normalization exists there mainly to back a
 * "most visited" overview grid we don't have; a flat, per-URL localStorage
 * list (same persistence tier bookmarks/downloads already use) covers
 * everything a History page and suggestion matching actually need.
 */
export class OsBrowserHistoryStore {
  constructor(storage) {
    this.storage = storage;
  }

  static STORAGE_KEY = "appmage.browser.history";
  static MAX_ENTRIES = 5000;

  get() {
    try {
      return JSON.parse(this.storage.getItem(OsBrowserHistoryStore.STORAGE_KEY) || "[]");
    } catch {
      return [];
    }
  }

  _save(entries) {
    // Storage is full: the oldest visits make room, so that new ones are still remembered.
    for (let count = Math.min(entries.length, OsBrowserHistoryStore.MAX_ENTRIES); ; count = Math.floor(count / 2)) {
      try { return this.storage.setItem(OsBrowserHistoryStore.STORAGE_KEY, JSON.stringify(entries.slice(0, count))); } catch { if (!count) return; }
    }
  }

  // Called once per real navigation (never for internal/about: pages or
  // incognito tabs -- see OsBrowserApp's tab:url handler). Existing visits
  // to the same URL are updated in place (title/favicon refreshed,
  // visitCount incremented) and moved to the front, matching how every
  // real browser's history/suggestion ranking favors recency.
  //
  // Returns what `undoVisit` needs to take this visit back (a load that then failed
  // is not a visit; Epiphany likewise freezes history for its error pages).
  addVisit(url, title, favicon) {
    if (!url) return null;
    const entries = this.get();
    const idx = entries.findIndex(e => e.url === url);
    const undo = { url, index: idx, previous: idx === -1 ? null : { ...entries[idx] } };
    if (idx !== -1) {
      const [existing] = entries.splice(idx, 1);
      existing.title = title || existing.title;
      existing.favicon = favicon || existing.favicon;
      existing.visitCount = (existing.visitCount || 1) + 1;
      existing.lastVisitTime = Date.now();
      entries.unshift(existing);
    } else {
      entries.unshift({ url, title: title || url, favicon: favicon || null, visitCount: 1, lastVisitTime: Date.now() });
    }
    this._save(entries);
    return undo;
  }

  /** Takes back the visit `addVisit` returned `undo` for: the URL's entry is as it was before. */
  undoVisit(undo) {
    if (!undo?.url) return;
    const entries = this.get().filter(e => e.url !== undo.url);
    if (undo.previous) entries.splice(Math.min(Math.max(undo.index, 0), entries.length), 0, undo.previous);
    this._save(entries);
  }

  updateTitle(url, title) {
    if (!url || !title) return;
    const entries = this.get();
    const entry = entries.find(e => e.url === url);
    if (entry) {
      entry.title = title;
      this._save(entries);
    }
  }

  /** The icon arrives after the visit is recorded; set it on that entry. */
  setFavicon(url, favicon) {
    if (!url || !favicon) return;
    const entries = this.get();
    const entry = entries.find(e => e.url === url);
    if (entry && entry.favicon !== favicon) {
      entry.favicon = favicon;
      this._save(entries);
    }
  }

  remove(url) {
    this._save(this.get().filter(e => e.url !== url));
  }

  clear() {
    this._save([]);
  }

  /** Start of a "Delete browsing data" range, in ms; null for all time (the shell uses the same spans). */
  static rangeStart(timeRange, now = Date.now()) {
    const hours = { hour: 1, day: 24, week: 7 * 24 }[timeRange];
    return hours ? now - hours * 3_600_000 : null;
  }

  /**
   * Removes the addresses visited since `since` and returns them. Only the last visit of an address is
   * kept, so one visited both before and in the range goes completely: nothing from the range stays.
   */
  clearSince(since) {
    const entries = this.get();
    const inRange = entry => !(entry.lastVisitTime < since);
    this._save(entries.filter(entry => !inRange(entry)));
    return entries.filter(inRange).map(entry => entry.url);
  }

  // Case-insensitive substring match over title/url, most-recent first,
  // capped -- used by both the History page's own search box and the
  // omnibox's suggestion dropdown.
  search(query, limit = 6) {
    const q = (query || "").trim().toLowerCase();
    if (!q) return [];
    return this.get()
      .filter(e => e.title?.toLowerCase().includes(q) || e.url?.toLowerCase().includes(q))
      .slice(0, limit);
  }
}
