import { OmniSearchProvider } from "../../search/OmniSearchProvider.js";

// Session-local. A search cannot instantiate a service, refresh a catalogue or start a Box.
class SessionCatalogs extends Map {
  // The same ID set the registry already used to merge host and provider apps.
  published = new Set();

  set(id, index) {
    this.delete(id);
    super.set(id, index);
    this.scheduleExpiry(id);
    return this;
  }

  scheduleExpiry(id) {
    const index = this.get(id);
    if (!index) return;
    const delay = Math.ceil(index.expires - Date.now());
    if (!(delay > 0)) return this.delete(id);
    // Do not pin the session for the six-hour package cache lifetime.
    // Recheck the deadline after a clock change. Lookup also checks it.
    index.expiry = setTimeout(expireHints, Math.min(delay, 2 ** 31 - 1), new WeakRef(this), id);
    index.expiry.unref();
  }

  delete(id) {
    clearTimeout(this.get(id)?.expiry);
    return super.delete(id);
  }

  clear() {
    for (const id of this.keys()) this.delete(id);
  }
}

function expireHints(session, id) {
  session.deref()?.scheduleExpiry(id);
}

const sessions = new WeakMap();
export function catalogHints(server) {
  if (!sessions.has(server)) sessions.set(server, new SessionCatalogs());
  return sessions.get(server);
}

function lowerBound(rows, key) {
  let low = 0, high = rows.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (rows[mid] < key) low = mid + 1;
    else high = mid;
  }
  return low;
}

// Sort small runs between event-loop turns. Keep only detached names for large
// distro indexes, never the TSV, descriptions, icons or package records.
export class CatalogHints {
  constructor(definition, snapshot, session) {
    this.session = session;
    this.definition = definition;
    this.revision = snapshot.revision;
    this.expires = snapshot.expires;
    this.runs = [];
    this.apps = new Map();
    this.byFirstWord = new Map();
    this.installed = new Set();
  }

  async build(rows, current) {
    const runs = [];
    let run = [];
    let processed = 0;
    for (const row of rows) {
      if (typeof row === "string") { if (this.allowed(row)) run.push(row); }
      else if (row.available !== false && !row.installed && !row.reason && row.id && row.name && this.allowed(row.id)) {
        const key = row.name.toLowerCase() + "\0" + row.id;
        if (!this.apps.has(key)) {
          const item = { id: row.id, name: row.name };
          this.apps.set(key, item);
          run.push(key);
          // Only named applications need phrase matching. Distro packages
          // continue to use the same sorted runs as prefix search.
          const [first] = OmniSearchProvider.nameWords(row.name, [], { mention: true });
          if (first) {
            const group = this.byFirstWord.get(first);
            if (group) group.push(item);
            else this.byFirstWord.set(first, [item]);
          }
        }
      }
      if (++processed % 2048 === 0) {
        if (run.length) runs.push(run.sort());
        run = [];
        await new Promise(resolve => setImmediate(resolve));
        if (!current()) return;
      }
    }
    if (run.length) runs.push(run.sort());
    this.runs = runs;
  }

  claimed(id) {
    return this.installed.has(id) || this.session?.published.has(id);
  }

  contains(id) {
    if (!id || typeof id !== "string" || Date.now() >= this.expires || !this.runs.length || this.claimed(id)) return false;
    if (!this.apps.size) return this.lookup(id, 1, true).length === 1;
    for (const item of this.apps.values()) if (item.id === id) return true;
    return false;
  }

  /** Sorted prefix lookup. A name already claimed (installed, or a published host or provider ID)
   * is never returned; `onClaimed` receives it instead, so a caller can say where it is. */
  lookup(query, limit, exact = false, onClaimed = null) {
    if (!query || Date.now() >= this.expires || !this.runs.length || limit <= 0) return [];
    const cursors = this.runs.map(run => lowerBound(run, query));
    const found = [];
    let previous;
    while (found.length < limit) {
      let key;
      let next;
      for (let i = 0; i < this.runs.length; i++) {
        const candidate = this.runs[i][cursors[i]];
        if (candidate !== undefined && (key === undefined || candidate < key)) {
          key = candidate;
          next = i;
        }
      }
      if (key === undefined || !key.startsWith(query)) break;
      cursors[next]++;
      if (key === previous) continue;
      previous = key;
      const item = this.apps.get(key) || { name: key, id: key };
      if (exact && item.name.toLowerCase() !== query) break;
      if (!this.claimed(item.id)) found.push(item);
      else onClaimed?.(item);
    }
    return found;
  }
}
