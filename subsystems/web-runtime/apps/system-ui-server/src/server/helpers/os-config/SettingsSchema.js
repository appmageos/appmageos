// The user-facing settings the Assistant changes one at a time (settings-schema.json).
// Used by OSConfigurationService.setSetting at run time and by the catalogue generator.
import { readFile } from "node:fs/promises";

export const SETTINGS_SCHEMA_URL = new URL("./settings-schema.json", import.meta.url);

let cached = null;
export async function loadSettingsSchema() {
  return cached || (cached = JSON.parse(await readFile(SETTINGS_SCHEMA_URL, "utf8")));
}

/** The description of one setting, or null (unknown group or key, or an internal key). */
export function settingSpec(schema, group, key) {
  return schema?.groups?.[group]?.settings?.[key] || null;
}

/** The value to store, or an error: { value } | { error }. */
export function checkSettingValue(spec, value, current) {
  // "bigger", "a bit louder": a number may be given relative to what it is now ("+2",
  // "-1"), since the asker rarely knows the current value. Kept within the range.
  if (spec.type === "integer" && typeof value === "string" && /^[+-]\d+$/u.test(value.trim())) {
    if (!Number.isInteger(current)) return { error: "has no current value to change by a step; give a number" };
    const target = current + Number(value.trim());
    return checkSettingValue(spec, Math.min(spec.max ?? target, Math.max(spec.min ?? target, target)));
  }
  switch (spec.type) {
    case "boolean":
      if (typeof value === "boolean") return { value };
      if (value === "true" || value === "false") return { value: value === "true" };
      return { error: "expects true or false" };
    case "integer": {
      const n = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
      if (!Number.isInteger(n)) return { error: "expects a whole number" };
      if ((spec.min !== undefined && n < spec.min) || (spec.max !== undefined && n > spec.max)) return { error: `expects ${spec.min} to ${spec.max}` };
      return { value: n };
    }
    case "enum": {
      if (spec.values.includes(value)) return { value };
      // A number given as text ("1.25") is that number (display.scale).
      const asNumber = typeof value === "string" && value.trim() !== "" ? Number(value) : NaN;
      if (spec.values.includes(asNumber)) return { value: asNumber };
      // The word a person used for a value is that value: "Tamil" is ta, "black and white" is
      // grayscale. A label lists its names separated by commas; case is ignored.
      const said = typeof value === "string" ? value.trim().toLowerCase() : "";
      const named = said && spec.values.find((v) => String(v).toLowerCase() === said
        || String(spec.valueLabels?.[v] || "").split(",").some((name) => name.trim().toLowerCase() === said));
      return named ? { value: named } : { error: `expects one of: ${spec.values.join(", ")}` };
    }
    case "color":
      return typeof value === "string" && /^#[0-9a-f]{6}$/iu.test(value) ? { value: value.toLowerCase() } : { error: "expects a colour like #22c55e" };
    case "string": {
      if (!(typeof value === "string" && value.trim() && value.length <= (spec.maxLength || 200))) return { error: "expects some text" };
      // A declared pattern (locale.formats: a locale name) is the whole value, never part of it.
      if (spec.pattern && !new RegExp(spec.pattern, "u").test(value.trim())) return { error: `expects text matching ${spec.pattern}` };
      return { value: value.trim() };
    }
    default:
      return { error: `unsupported setting type ${spec.type}` };
  }
}

/**
 * A setting kept on each entry of a list in its group (`each`: display.scale is on every screen in `monitors`):
 * its value is the first switched-on entry's. Others are plain keys of the group.
 */
export function readSettingValue(spec, settings, key) {
  if (!spec?.each) return settings?.[key];
  const items = Array.isArray(settings?.[spec.each]) ? settings[spec.each] : [];
  return (items.find((item) => item?.enabled !== false) || items[0])?.[key];
}

/** The group with the value written (on every switched-on entry for `each`), or null when there is nowhere to put it. */
export function writeSettingValue(spec, settings, key, value) {
  if (!spec?.each) return { ...settings, [key]: value };
  const items = Array.isArray(settings?.[spec.each]) ? settings[spec.each] : [];
  if (!items.length) return null;
  return { ...settings, [spec.each]: items.map((item) => (item?.enabled === false ? item : { ...item, [key]: value })) };
}

/**
 * A setting's (or group's) `requires`. The string form names another setting of the same
 * group that must be on first (magnifierZoom requires "magnifier"). The list form may also hold
 * availability conditions the resolver (helpers/availability.js) decides: "media:kept",
 * "feature:sync", "network.internet". A list entry with no ":" and no "." is the sibling setting.
 */
const isCondition = (entry) => typeof entry === "string" && (entry.includes(":") || entry.includes("."));
export function settingParent(spec) {
  const requires = spec?.requires;
  if (typeof requires === "string") return requires;
  return Array.isArray(requires) ? requires.find((entry) => typeof entry === "string" && entry && !isCondition(entry)) || null : null;
}
/** The availability conditions a setting or group declares (never the sibling-setting form). */
export function settingConditions(spec) {
  return Array.isArray(spec?.requires) ? spec.requires.filter(isCondition) : [];
}

/**
 * What a change still waits on: a setting that only shows while another of its group is on
 * (`requires`). "Magnify the screen four times" set the zoom with the magnifier off, and the
 * reply said the screen was magnified (2026-12-07 test laptop, g.a11y.zoom-amount). null when nothing.
 */
export function settingWaitsOn(spec, group, settings = {}, schema = null) {
  const parent = settingParent(spec);
  if (!parent || settings?.[parent] === true) return null;
  const label = String(settingSpec(schema, group, parent)?.label || parent).split(":")[0];
  return `${label} (${group}.${parent}) is off, so this shows only once it is on: turn it on too if the person wants to see it now.`;
}

/**
 * The setting a change waits on, as data: { setting, label, own } where own are the words
 * of this setting's name that are not the other's ("view" in "Magnifier view"). A request that
 * names only this setting is about this one: "set magnifier view to lens" also turned the
 * magnifier on (2026-12-07 run 153529, g.set.accessibility.magnifierMode.lens). null when nothing.
 */
export function settingWaitsFor(spec, group, settings = {}, schema = null) {
  const parent = settingParent(spec);
  if (!parent || settings?.[parent] === true) return null;
  const label = String(settingSpec(schema, group, parent)?.label || parent).split(/[:(]/u)[0].trim();
  const theirs = new Set(label.toLowerCase().split(/[^a-z]+/u));
  const own = String(spec?.label || "").split(/[:(]/u)[0].toLowerCase().split(/[^a-z]+/u)
    .filter((w) => w.length > 2 && !theirs.has(w) && !["the", "what", "and", "how", "only", "also", "with"].includes(w));
  return { setting: `${group}.${parent}`, label, own };
}

/** JSON Schema for a setting's value (the catalogue's input for setting:<group>.<key>). */
export function valueSchema(spec) {
  switch (spec.type) {
    case "boolean": return { type: "boolean" };
    case "integer": return { anyOf: [
      { type: "integer", ...(spec.min !== undefined ? { minimum: spec.min } : {}), ...(spec.max !== undefined ? { maximum: spec.max } : {}) },
      { type: "string", pattern: "^[+-][0-9]+$", description: "a step from the current value, e.g. \"+2\" for bigger, \"-2\" for smaller" }] };
    case "enum": return { type: "string", enum: spec.values };
    case "color": return { type: "string", pattern: "^#[0-9a-fA-F]{6}$" };
    default: return { type: "string", maxLength: spec.maxLength || 200, ...(spec.pattern ? { pattern: spec.pattern } : {}) };
  }
}

/**
 * Keys of a group's defaults that are neither described nor internal, and described keys the
 * defaults don't have: both mean the schema has drifted.
 */
export function schemaDrift(schema, group, defaults) {
  const spec = schema.groups[group];
  const known = new Set([...Object.keys(spec.settings || {}), ...Object.keys(spec.internal || {})]);
  return {
    undescribed: Object.keys(defaults || {}).filter((key) => !known.has(key)),
    missing: Object.entries(spec.settings || {}).filter(([key, item]) => !item.optional && !(key in (defaults || {}))).map(([key]) => key),
  };
}

/**
 * The settings that follow the person to their other computers, as declared in the
 * schema (a group's sync category, portable: false, alsoInternal, syncGroups). keys: null means
 * every key of the group.
 * @returns {Array<{ group: string, category: string, keys: string[]|null }>}
 */
export function portableSettings(schema) {
  const out = [];
  for (const [group, spec] of Object.entries(schema?.groups || {})) {
    if (!spec?.sync?.category) continue;
    const keys = Object.entries(spec.settings || {}).filter(([, s]) => s?.portable !== false).map(([key]) => key);
    out.push({ group, category: spec.sync.category, keys: [...keys, ...(spec.sync.alsoInternal || [])] });
  }
  for (const [group, spec] of Object.entries(schema?.syncGroups || {})) {
    if (spec?.category && !out.some((g) => g.group === group)) out.push({ group, category: spec.category, keys: null });
  }
  return out;
}
