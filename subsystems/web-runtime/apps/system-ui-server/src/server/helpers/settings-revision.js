// Revision-guarded settings saves.
// Spec: project/docs/architecture/design/subsystems/web-runtime/apps/settings-app.md,
// "Saving settings and concurrent writers".
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

/** The revision of a stored settings file: a short hash of its text, "none" while there is no file. */
export function settingsRevision(text) {
  if (text === null || text === undefined) return "none";
  return createHash("sha256").update(String(text)).digest("hex").slice(0, 16);
}

const own = (object, key) => Object.prototype.hasOwnProperty.call(object || {}, key);
const same = (a, b) => isDeepStrictEqual(a, b);

/**
 * Key-level three-way merge. `base` is what the caller read, `mine` what it wants to store and
 * `current` what is stored now. Only the keys the caller changed (mine vs base) are applied to
 * `current`; a key that the other writer also changed to a different value is a conflict.
 */
export function mergeSettingsByKey(base, mine, current) {
  const merged = { ...(current || {}) };
  const conflicts = [];
  const keys = new Set([...Object.keys(base || {}), ...Object.keys(mine || {})]);
  for (const key of keys) {
    const inBase = own(base, key), inMine = own(mine, key), inCurrent = own(current, key);
    if (inBase === inMine && same(base[key], mine[key])) continue; // the caller left this key alone
    const otherKeptBase = inBase === inCurrent && same(base?.[key], current?.[key]);
    const otherAgrees = inMine === inCurrent && same(mine?.[key], current?.[key]);
    if (!otherKeptBase && !otherAgrees) { conflicts.push(key); continue; }
    if (inMine) merged[key] = structuredClone(mine[key]);
    else delete merged[key];
  }
  return { merged, conflicts: conflicts.sort() };
}

export function settingsConflict(name, keys, revision) {
  const list = keys.length ? keys.join(", ") : "the whole group";
  return Object.assign(new Error(`Settings '${name}' were changed elsewhere since they were read (${list}). Reload and apply again.`),
    { code: "SETTINGS_CONFLICT", keys, revision, details: { keys, revision } });
}
