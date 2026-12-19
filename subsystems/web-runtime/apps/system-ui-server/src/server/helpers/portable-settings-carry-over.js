// Installer step "What comes with you" (First-Run Experience spec §5):
// the portable settings chosen while trying AppMageOS go into the installed system's first home.
//
// Which settings are portable is the schema's answer (SettingsSchema.portableSettings, the same
// list that follows a person between computers). The live session's installer service
// takes a snapshot (portableSnapshot); appmage-installerd checks it and appmage-userctl writes it
// into the new encrypted home while homed creates it (users.carry_over_skeleton), 0600:
//
//   ~/.config/appmage/pending/portable-settings.json
//   { schemaVersion: 1, settings: { <group>: { <key>: value } } }
//
// At first login AccountSyncService applies it the way a sync from another computer is applied
// (applySettingChanges: the desktop style and light/dark through their own steps) and deletes the
// file. Only groups and keys the schema declares portable are applied, whatever the file says.
// The path is also named in appmage_dbus_server/users.py (CARRIED_SETTINGS_RELATIVE).
import os from "node:os";
import path from "node:path";
import { readFile, unlink } from "node:fs/promises";
import { portableSettings } from "./os-config/SettingsSchema.js";

export const CARRIED_SETTINGS_RELATIVE = ".config/appmage/pending/portable-settings.json";
export const CARRIED_SETTINGS_SCHEMA = 1;
export const CARRIED_SETTINGS_MAX_BYTES = 256 * 1024;

export const carriedSettingsPath = (home = os.homedir()) => path.join(home, CARRIED_SETTINGS_RELATIVE);

/** The portable settings now, { group: { key: value } }; groups without a portable value are left out. */
export async function portableSnapshot(schema, access) {
  const out = {};
  for (const { group, keys } of portableSettings(schema)) {
    let values;
    try { values = (await access.get(group)) || {}; } catch { continue; }
    const picked = {};
    for (const key of keys || Object.keys(values)) {
      if (key === "version" || values[key] === undefined) continue;
      picked[key] = values[key];
    }
    if (Object.keys(picked).length) out[group] = { ...(out[group] || {}), ...picked };
  }
  return JSON.stringify(out).length <= CARRIED_SETTINGS_MAX_BYTES ? out : {};
}

/**
 * First login: apply the carried file once and delete it. Returns { applied: [groups] } or null
 * when there is none. A file that can't be read is deleted too (it would never become readable).
 */
export async function applyCarriedSettings({ file = carriedSettingsPath(), schema, access, log = null }) {
  let raw;
  try { raw = await readFile(file, "utf8"); } catch (error) {
    if (error.code === "ENOENT") return null;
    log?.warn?.("Carried settings unreadable", { code: error.code });
    return null;
  }
  const applied = [];
  try {
    let data = null;
    try { data = raw.length <= CARRIED_SETTINGS_MAX_BYTES ? JSON.parse(raw) : null; } catch { data = null; }
    if (data?.schemaVersion !== CARRIED_SETTINGS_SCHEMA || !data.settings || typeof data.settings !== "object") {
      log?.warn?.("Carried settings not in a known form");
      return { applied };
    }
    for (const { group, keys } of portableSettings(schema)) {
      const values = data.settings[group];
      if (!values || typeof values !== "object" || Array.isArray(values)) continue;
      const changes = {};
      for (const [key, value] of Object.entries(values)) {
        if (key === "version" || (keys && !keys.includes(key))) continue;
        changes[key] = value;
      }
      if (!Object.keys(changes).length) continue;
      try {
        await access.apply(group, changes);
        applied.push(group);
      } catch (error) {
        log?.warn?.("Carried settings group not applied", { group, code: error?.code || "APPLY_FAILED" });
      }
    }
    return { applied };
  } finally {
    await unlink(file).catch(() => {});
  }
}
