// A settings group file keeps only what a person (or the Assistant) chose; every other key comes
// from the group's shipped defaults (src/server/defaults/<group>.json) when it is read. Before
// 0.3 the first read wrote the whole defaults file into the user's group file and every save wrote
// the whole merged document back, so a default was frozen into every existing user's file and a
// later change of that default never reached them (2026-12-16 test laptop: desktop-behavior
// rememberWorkspace stayed true after its default became false, and apps kept jumping to their
// last workspace).
//
// Two parts (settings-app.md, "What a group file keeps"):
//  - storedSettings(): what a save writes. Keys already in the file stay (they may be a person's
//    choice), a key this save changes is kept, and a key left at its default is not written.
//  - CHANGED_DEFAULTS + dropFrozenDefaults(): a one-time pass, at session-server start, over files
//    written before that: a key whose stored value is still the OLD default of a declared change,
//    and that the settings history does not show anyone setting, is dropped so the new default
//    applies. Each declared change runs once per user (its id is kept in APPLIED_FILE), so a
//    person's later choice of the old value is never dropped again after the history forgets it.
import { isDeepStrictEqual } from "node:util";

/** Where the ids of the declared default changes already applied for this user are kept. */
export const APPLIED_FILE = "settings-defaults-applied.json";

/**
 * Every default we change after users have files: the group, the key, and the value it had
 * before (`from`). For a list that people add to, `listed` is the one item the default no longer
 * has: it is taken out of the stored list and the rest stays. Add an entry whenever a shipped default in src/server/defaults changes; never
 * edit or remove one that has shipped (its id is how a user's pass is remembered).
 */
export const CHANGED_DEFAULTS = Object.freeze([
  // 0.3: apps open where the desktop places them, not on their last workspace and position.
  { id: "0.3-desktop-behavior-rememberWorkspace", group: "desktop-behavior", key: "rememberWorkspace", from: true, to: false },
  { id: "0.3-desktop-behavior-rememberPosition", group: "desktop-behavior", key: "rememberPosition", from: true, to: false },
  // 0.3.1: Print Queue is in the launcher. Hiding or showing any other app had copied the whole default list.
  { id: "0.3.1-launcher-apps-print-queue", group: "launcher-apps", key: "hidden", listed: "org.appmage.PrintQueue" },
]);

const isObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);

/**
 * The document a save writes. `next` is the whole group as the caller wants it (defaults
 * included, as reads return it), `before` the user's stored file (null when there is none),
 * `defaults` the shipped defaults. A key is written when it is already in the stored file, when
 * this save changes its value, or when it differs from its default; a key left at its default
 * and not stored before is left out, so a later change of that default reaches this user.
 */
export function storedSettings(next, before, defaults) {
  if (!isObject(next)) return next;
  const stored = isObject(before) ? before : {};
  const shipped = isObject(defaults) ? defaults : {};
  const out = {};
  for (const [key, value] of Object.entries(next)) {
    if (value === undefined) continue;
    // Not stored before, so its value was the default: a value other than the default is this save's change.
    if (Object.hasOwn(stored, key) || !Object.hasOwn(shipped, key) || !isDeepStrictEqual(value, shipped[key])) out[key] = value;
  }
  return out;
}

/**
 * True when the settings history shows someone setting group.key to value. A change from "not
 * stored" to a value inside a save of several keys is the old whole-file write (every default
 * written at once), not a choice, so it does not count; a single-key change does.
 */
export function explicitlySet(entries, group, key, value) {
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (entry?.group !== group || entry.undone || !Array.isArray(entry.changes)) continue;
    for (const change of entry.changes) {
      if (change?.key !== key || change.large || change.removed) continue;
      if (!isDeepStrictEqual(change.to, value)) continue;
      if (!change.unset || entry.changes.length === 1) return true;
    }
  }
  return false;
}

/**
 * Apply the declared default changes to one group's stored file. Returns the file to write
 * (null when nothing changes) and what was dropped or kept, for the log.
 */
export function dropFrozenDefaults(stored, changes, historyEntries) {
  if (!isObject(stored)) return { next: null, dropped: [], kept: [] };
  const next = { ...stored };
  const dropped = [];
  const kept = [];
  for (const change of changes) {
    if (change.listed !== undefined) {
      if (!Array.isArray(next[change.key]) || !next[change.key].includes(change.listed)) continue;
      next[change.key] = next[change.key].filter((item) => item !== change.listed);
      dropped.push(change.key);
      continue;
    }
    if (!Object.hasOwn(next, change.key) || !isDeepStrictEqual(next[change.key], change.from)) continue;
    if (explicitlySet(historyEntries, change.group, change.key, change.from)) { kept.push(change.key); continue; }
    delete next[change.key];
    dropped.push(change.key);
  }
  return { next: dropped.length ? next : null, dropped, kept };
}
