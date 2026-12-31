// "undo that". Every settings save is diffed against the file it replaces and the
// changed keys are kept in a short per-user history: group, key, value before and after, when,
// and who made it (the person, or the Assistant). Undo puts the values back, reads them back,
// and is itself a change in the history.
//
// Never kept: secret-looking keys, groups that hold accounts or machine state, and keys the
// settings schema marks internal. A save that changes nothing records nothing.
import { AsyncLocalStorage } from "node:async_hooks";
import { isDeepStrictEqual } from "node:util";
import { randomBytes } from "node:crypto";
import { elevationNeeds } from "./elevation-needs.js";
import { writer } from "./whose-words.js";

export const HISTORY_FILE = "settings-history.json";
export const HISTORY_LIMIT = 100;
const COALESCE_MS = 15_000;
const MAX_VALUE_BYTES = 64 * 1024;
const SECRET_KEY = /(pass(word|phrase)?|secret|token|api[-_]?key|credential|private[-_]?key|cookie|session[-_]?key)/iu;
const SKIP_GROUP = /^(online_accounts|supernet|wallpaper-state|desktop-canvas|settings-history)$|(secret|credential|token|cache)/iu;

/** Set while undo runs, so its own save is recorded as the undo of that entry. */
export const historyNote = new AsyncLocalStorage();

/** Who is changing settings now: "you", "assistant", "automation" or "app" (whose-words.js). */
export function currentActor() {
  return { person: "you" }[writer()] || writer();
}

/** The Assistant conversation making the change, if any (its RPC call context). */
export function currentThread() {
  const thread = elevationNeeds.getStore()?.threadId;
  return typeof thread === "string" && thread ? thread : null;
}

const sizeOf = (value) => (value === undefined ? 0 : Buffer.byteLength(JSON.stringify(value)));

/**
 * The keys a save changes: [{ key, from, to }]. Secret keys and the schema's internal keys are
 * left out; a value too large to keep is marked so undo skips it.
 */
export function diffSettings(before, after, { internal = {} } = {}) {
  const prev = before && typeof before === "object" ? before : {};
  const next = after && typeof after === "object" ? after : {};
  const changes = [];
  for (const key of new Set([...Object.keys(prev), ...Object.keys(next)])) {
    if (SECRET_KEY.test(key) || Object.hasOwn(internal, key)) continue;
    if (isDeepStrictEqual(prev[key], next[key])) continue;
    if (sizeOf(prev[key]) > MAX_VALUE_BYTES || sizeOf(next[key]) > MAX_VALUE_BYTES) changes.push({ key, large: true });
    else changes.push({ key, ...(prev[key] === undefined ? { unset: true } : { from: prev[key] }), ...(next[key] === undefined ? { removed: true } : { to: next[key] }) });
  }
  return changes;
}

export const recordableGroup = (group) => typeof group === "string" && !SKIP_GROUP.test(group);

/**
 * The keys of a group a save leaves out of the history: the schema's internal keys, except the
 * ones that are still the person's own (sync.alsoInternal: light or dark, the desktop style).
 * Leaving themeId out made "undo that" after a style change put back only the accent, and the
 * style stayed (2026-12-09 test laptop showcase s04).
 */
export function unrecordedKeys(spec = {}) {
  const kept = new Set(Array.isArray(spec?.sync?.alsoInternal) ? spec.sync.alsoInternal : []);
  return Object.fromEntries(Object.entries(spec?.internal || {}).filter(([key]) => !kept.has(key)));
}

/**
 * The plain names of a change's values ("Orion", "Windows"), from a value-to-name map: what the
 * desktop shows instead of the stored id (2026-12-10 showcase: "appearance.themeId: orion →
 * redmond-mic…" in the action strip).
 */
function valueNamesOf(change, map) {
  if (!map || typeof map !== "object" || change.large) return {};
  const name = (v) => (typeof v === "string" || typeof v === "number" || typeof v === "boolean") && Object.hasOwn(map, String(v)) ? String(map[String(v)]) : null;
  const fromName = change.unset ? null : name(change.from);
  const toName = change.removed ? null : name(change.to);
  return { ...(fromName ? { fromName } : {}), ...(toName ? { toName } : {}) };
}

/**
 * A setting's plain name and its values' plain names, from the settings schema: each setting's
 * `label` and `valueLabels` ("Spanish, Español" -> "Spanish"), and for the keys that stay the
 * person's own while internal (sync.alsoInternal), the plain words before ":" in its note
 * ("desktop style: OSConfigurationRpc.setDesktopStyle" -> "desktop style").
 * @returns {{ labels: Record<string,string>, names: Record<string,Record<string,string>> }}
 */
export function plainNamesOf(spec = {}) {
  const labels = {};
  const names = {};
  for (const [key, value] of Object.entries(spec?.settings || {})) {
    if (value?.label) labels[key] = value.label;
    if (value?.valueLabels) names[key] = Object.fromEntries(Object.entries(value.valueLabels).map(([v, l]) => [v, String(l).split(",")[0].trim()]));
  }
  for (const key of Array.isArray(spec?.sync?.alsoInternal) ? spec.sync.alsoInternal : []) {
    const note = String(spec?.internal?.[key] || "").split(":")[0].trim();
    if (!labels[key] && note && /^[a-z][a-z ]{2,40}$/iu.test(note)) labels[key] = note.charAt(0).toUpperCase() + note.slice(1);
  }
  return { labels, names };
}

/**
 * Add one save to a history list (newest first, bounded). Repeated saves of the same keys by the
 * same actor within a few seconds (a slider being dragged) become one entry: first value to last.
 */
export function addEntry(entries, { group, changes, by, undoOf = null, labels = {}, names = {}, now = Date.now(), thread = null }) {
  const list = Array.isArray(entries) ? entries.slice() : [];
  if (!changes.length) return list;
  const named = changes.map((c) => ({ ...c, ...(labels[c.key] ? { label: labels[c.key] } : {}), ...valueNamesOf(c, names[c.key]) }));
  const last = list[0];
  // Only the person's own saves coalesce (a slider being dragged). Each of the Assistant's changes
  // is a request of its own: "like Windows", then "now like a Mac" within a few seconds became one
  // change, and "undo that" went back past Windows (2026-12-09 showcase s04).
  const sameKeys = last && by === "you" && last.group === group && last.by === by && (last.thread || null) === (thread || null) && !last.undoOf && !undoOf && !last.undone
    && last.changes.length === named.length && named.every((c) => last.changes.some((l) => l.key === c.key));
  if (sameKeys && now - Date.parse(last.at) < COALESCE_MS) {
    const merged = { ...last, at: new Date(now).toISOString(), changes: last.changes.map((l) => {
      const c = named.find((x) => x.key === l.key);
      if (l.large || c.large) return { key: l.key, large: true, ...(l.label ? { label: l.label } : {}) };
      const { to: _to, removed: _removed, toName: _toName, ...rest } = l;
      return { ...rest, ...(c.removed ? { removed: true } : { to: c.to }), ...(c.toName ? { toName: c.toName } : {}) };
    }).filter((l) => l.large || !isDeepStrictEqual(l.unset ? undefined : l.from, l.removed ? undefined : l.to)) };
    if (!merged.changes.length) list.shift(); else list[0] = merged;
    return list;
  }
  list.unshift({ id: randomBytes(4).toString("hex"), at: new Date(now).toISOString(), by, group, changes: named, ...(thread ? { thread } : {}), ...(undoOf ? { undoOf } : {}) });
  return list.slice(0, HISTORY_LIMIT);
}

/**
 * Apply the undo of one entry to the group's current settings. A key someone changed again since
 * is left alone and reported; a value too large to keep cannot be put back.
 */
export function undoPatch(entry, current) {
  const next = { ...(current || {}) };
  const restored = [];
  const skipped = [];
  for (const c of entry.changes) {
    if (c.large) { skipped.push({ key: c.key, label: c.label, reason: "too large to keep in the history" }); continue; }
    const expected = c.removed ? undefined : c.to;
    if (!isDeepStrictEqual(next[c.key], expected)) { skipped.push({ key: c.key, label: c.label, reason: "changed again since" }); continue; }
    if (c.unset) delete next[c.key]; else next[c.key] = c.from;
    restored.push({ key: c.key, label: c.label, from: expected ?? null, to: c.unset ? null : c.from });
  }
  return { next, restored, skipped };
}

/** Plain-language entries for the Assistant and Settings (values clipped). */
export function describeEntry(entry) {
  const show = (v) => { const s = v === undefined ? "default" : JSON.stringify(v); return s.length > 80 ? `${s.slice(0, 79)}…` : s; };
  return {
    id: entry.id, at: entry.at, by: entry.by, group: entry.group, undone: Boolean(entry.undone), ...(entry.undoOf ? { undoOf: entry.undoOf } : {}),
    changes: entry.changes.map((c) => ({ setting: `${entry.group}.${c.key}`, ...(c.label ? { label: c.label } : {}),
      ...(c.fromName ? { fromName: c.fromName } : {}), ...(c.toName ? { toName: c.toName } : {}),
      ...(c.large ? { note: "large value" } : { from: show(c.unset ? undefined : c.from), to: show(c.removed ? undefined : c.to) }) })),
  };
}
