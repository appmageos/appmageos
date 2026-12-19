// The world's time zones as the time zone picker needs them (installer and Settings › Date & Time,
// OsTimezonePicker.js): IANA name, the countries that use it and its principal city, read from the
// system's own tz database. Read-only, async, read once per process.
import { readFile } from "node:fs/promises";

// zone.tab gives every country its own row (Norway -> Europe/Oslo), which is what a person
// searching for their country expects; zone1970.tab merges countries that share a clock since
// 1970 (Norway -> Europe/Berlin) and is only the fallback when zone.tab is missing.
export const ZONE_TABLES = Object.freeze(["/usr/share/zoneinfo/zone.tab", "/usr/share/zoneinfo/zone1970.tab"]);

/** The principal city of an IANA zone: its last part, spaced ("America/Argentina/Buenos_Aires" -> "Buenos Aires"). */
export function zoneCity(zone) {
  return String(zone || "").split("/").pop().replaceAll("_", " ");
}

/** Rows of a zone.tab / zone1970.tab text: [{ zone, countryCodes, city, comment }], in file order. */
export function parseZoneTab(text) {
  const rows = [];
  const seen = new Map();
  for (const line of String(text || "").split("\n")) {
    if (!line || line.startsWith("#")) continue;
    const [codes, , zone, comment = ""] = line.split("\t");
    if (!zone || !codes) continue;
    const countryCodes = codes.split(",").map(code => code.trim().toUpperCase()).filter(code => /^[A-Z]{2}$/.test(code));
    const existing = seen.get(zone);
    if (existing) {
      for (const code of countryCodes) if (!existing.countryCodes.includes(code)) existing.countryCodes.push(code);
      continue;
    }
    const row = { zone, countryCodes, city: zoneCity(zone), comment: comment.trim() };
    seen.set(zone, row);
    rows.push(row);
  }
  return rows;
}

let cached = null;

/** The first readable table of `paths`, parsed, plus UTC; [] plus UTC when none can be read. */
export async function readTimezoneTable(paths = ZONE_TABLES) {
  if (cached && paths === ZONE_TABLES) return cached;
  let rows = [];
  for (const file of paths) {
    const text = await readFile(file, "utf8").catch(() => "");
    rows = parseZoneTab(text);
    if (rows.length) break;
  }
  if (!rows.some(row => row.zone === "UTC")) rows.push({ zone: "UTC", countryCodes: [], city: "UTC", comment: "" });
  if (paths === ZONE_TABLES) cached = rows;
  return rows;
}

/** Test seam: forget the cached table. */
export function resetTimezoneTable() { cached = null; }
