// Keyboard and search rules of the shortcut sheet, kept apart from the DOM so they are tested.

/** Whether a row's text holds every word typed (any order, any case). */
export function rowMatches(text, query) {
  const words = String(query || "").toLowerCase().split(/\s+/u).filter(Boolean);
  const haystack = String(text || "").toLowerCase();
  return words.every((word) => haystack.includes(word));
}

/**
 * Where a key moves focus in a list of `count` rows, from row `index` (-1: the search box).
 * Returns a row index, -1 for the search box, or null when the key isn't a move.
 * Home/End only move from a row: in the search box they move the text cursor.
 */
export function nextIndex(key, index, count, { inSearch = index < 0 } = {}) {
  if (!count) return null;
  if (inSearch && (key === "Home" || key === "End")) return null;
  const to = { ArrowDown: index + 1, ArrowUp: index - 1, Home: 0, End: count - 1, PageDown: index + 8, PageUp: index - 8 }[key];
  if (to === undefined) return null;
  if (to < 0) return -1;
  return Math.min(count - 1, to);
}

/** One row per name: two bindings that do the same (Super+A and Super+C open the Assistant) show
 * as one row with both key combinations. Keeps the first one's place. */
export function mergeRows(items, titleOf) {
  const rows = new Map();
  for (const item of items) {
    const title = titleOf(item);
    const row = rows.get(title);
    if (row) { if (!row.keys.includes(item.keys)) row.keys.push(item.keys); }
    else rows.set(title, { title, does: item.does, keys: [item.keys] });
  }
  return [...rows.values()];
}
