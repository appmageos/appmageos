// The one time zone picker ("timezone selector is a bit irritating, we need a
// better way"), used by the installer's time zone screen and its "Before you start" strip, and by
// Settings › Date & Time (system time zone and world clocks). Apps import it through
// "@appmage/app-sdk/timezone-picker".
//
// The choice is one line ("India — Kolkata · 5:32 PM (UTC+5:30)") with Change. Change opens one
// search field: type a city, a country or a familiar city that is not a zone name (Bengaluru,
// San Francisco) and the matches appear at once with their local time and UTC offset. With nothing
// typed it lists only the suggestion, the current choice, recently used zones and the rest of the
// current country, never all 400 zones. The value is always an IANA zone name.
//
// The zone -> countries table comes from the system's tz database (SystemRpc.listTimezones, read
// once). Without it the picker still works from the engine's own zone list, by city only.
//
// Guessing a zone (suggestTimezone): the system's zone when it is not UTC (someone chose it), then
// `geo`, a rough location the caller got from SystemRpc.guessLocation (Ubuntu's location lookup,
// asked only while online), then the country of the chosen language or keyboard.
// The picker itself never uses the network, and a guess never replaces a zone the person picked.

import { escapeHtml } from "../core/Security.js";
const RECENT_KEY = "appmage.timezone.recent";
const RECENT_MAX = 5;
const RESULT_MAX = 40;
const STYLE_ID = "os-timezone-picker-style";

function translate(key, replacements = null, own = null) {
  if (typeof own === "function") return own(key, replacements);
  const manager = globalThis.translationManager || globalThis.desktopApp?.translationManager;
  if (manager?.t) return manager.t(key, replacements);
  if (!replacements) return key;
  return String(key).replace(/\{\{?(\w+)\}?\}/g, (match, name) => (name in replacements ? String(replacements[name]) : match));
}


/** Lower case, no accents, "_" "/" "-" as spaces: "São_Paulo" and "sao paulo" compare equal. */
export function normalizeQuery(text) {
  return String(text ?? "").normalize("NFD").replace(/[̀-ͯ]/g, "")
    .toLowerCase().replace(/[_/\-.,'’()]+/g, " ").replace(/\s+/g, " ").trim();
}

// Names the engine (ICU) still reports for zones the tz database has renamed, and UTC spellings.
const LEGACY_ZONES = Object.freeze({
  "Asia/Calcutta": "Asia/Kolkata", "Asia/Katmandu": "Asia/Kathmandu", "Asia/Saigon": "Asia/Ho_Chi_Minh",
  "Asia/Rangoon": "Asia/Yangon", "Europe/Kiev": "Europe/Kyiv", "America/Buenos_Aires": "America/Argentina/Buenos_Aires",
  "America/Godthab": "America/Nuuk", "Atlantic/Faeroe": "Atlantic/Faroe", "Pacific/Truk": "Pacific/Chuuk",
  "Pacific/Ponape": "Pacific/Pohnpei", "Asia/Ulan_Bator": "Asia/Ulaanbaatar", "Asia/Dacca": "Asia/Dhaka",
  "America/Indianapolis": "America/Indiana/Indianapolis", "America/Louisville": "America/Kentucky/Louisville",
  "Etc/UTC": "UTC", "Etc/UCT": "UTC", "UCT": "UTC", "Etc/Universal": "UTC", "Universal": "UTC", "Etc/Zulu": "UTC",
  "Zulu": "UTC", "Etc/GMT": "UTC", "GMT": "UTC", "Etc/Greenwich": "UTC", "Greenwich": "UTC", "Etc/GMT0": "UTC",
});

/** The tz database's current name for a zone ("Asia/Calcutta" -> "Asia/Kolkata", "Etc/UTC" -> "UTC"). */
export function canonicalZone(zone) {
  const name = String(zone || "").trim();
  return LEGACY_ZONES[name] || name;
}

const isUtcZone = zone => canonicalZone(zone) === "UTC";

// The zone most people in a country with several zones live in (the tz database lists, for
// example, Australia/Lord_Howe first for Australia).
export const PRIMARY_ZONE = Object.freeze({
  US: "America/New_York", CA: "America/Toronto", AU: "Australia/Sydney", BR: "America/Sao_Paulo",
  RU: "Europe/Moscow", MX: "America/Mexico_City", ID: "Asia/Jakarta", CN: "Asia/Shanghai", KZ: "Asia/Almaty",
  AR: "America/Argentina/Buenos_Aires", CL: "America/Santiago", ES: "Europe/Madrid", PT: "Europe/Lisbon",
  DE: "Europe/Berlin", NZ: "Pacific/Auckland", UA: "Europe/Kyiv", CD: "Africa/Kinshasa", MN: "Asia/Ulaanbaatar",
  MY: "Asia/Kuala_Lumpur", EC: "America/Guayaquil", GL: "America/Nuuk", FM: "Pacific/Pohnpei", KI: "Pacific/Tarawa",
  PF: "Pacific/Tahiti", PG: "Pacific/Port_Moresby", UZ: "Asia/Tashkent", CY: "Asia/Nicosia", UM: "Pacific/Midway",
  MH: "Pacific/Majuro", PS: "Asia/Gaza", AQ: "Antarctica/McMurdo",
});

// Places people search for that are not zone names: [what they type, zone]. Cities first, then
// common abbreviations. Kept small on purpose: zone names already cover the biggest cities.
export const CITY_ALIASES = Object.freeze([
  ["Bengaluru", "Asia/Kolkata"], ["Bangalore", "Asia/Kolkata"], ["Mumbai", "Asia/Kolkata"], ["Bombay", "Asia/Kolkata"],
  ["New Delhi", "Asia/Kolkata"], ["Delhi", "Asia/Kolkata"], ["Chennai", "Asia/Kolkata"], ["Madras", "Asia/Kolkata"],
  ["Hyderabad", "Asia/Kolkata"], ["Pune", "Asia/Kolkata"], ["Calcutta", "Asia/Kolkata"], ["Ahmedabad", "Asia/Kolkata"],
  ["Coimbatore", "Asia/Kolkata"], ["Kochi", "Asia/Kolkata"],
  ["San Francisco", "America/Los_Angeles"], ["Seattle", "America/Los_Angeles"], ["San Diego", "America/Los_Angeles"],
  ["San Jose", "America/Los_Angeles"], ["Las Vegas", "America/Los_Angeles"], ["Portland", "America/Los_Angeles"],
  ["Silicon Valley", "America/Los_Angeles"],
  ["Washington", "America/New_York"], ["Boston", "America/New_York"], ["Miami", "America/New_York"],
  ["Atlanta", "America/New_York"], ["Philadelphia", "America/New_York"],
  ["Dallas", "America/Chicago"], ["Houston", "America/Chicago"], ["Austin", "America/Chicago"],
  ["Minneapolis", "America/Chicago"], ["New Orleans", "America/Chicago"], ["Salt Lake City", "America/Denver"],
  ["Montreal", "America/Toronto"], ["Ottawa", "America/Toronto"], ["Calgary", "America/Edmonton"],
  ["Rio de Janeiro", "America/Sao_Paulo"], ["Brasilia", "America/Sao_Paulo"],
  ["Beijing", "Asia/Shanghai"], ["Shenzhen", "Asia/Shanghai"], ["Guangzhou", "Asia/Shanghai"],
  ["Osaka", "Asia/Tokyo"], ["Kyoto", "Asia/Tokyo"], ["Abu Dhabi", "Asia/Dubai"], ["Doha", "Asia/Qatar"],
  ["Tel Aviv", "Asia/Jerusalem"], ["Saigon", "Asia/Ho_Chi_Minh"], ["Hanoi", "Asia/Ho_Chi_Minh"],
  ["Islamabad", "Asia/Karachi"], ["Lahore", "Asia/Karachi"], ["Kiev", "Europe/Kyiv"],
  ["Munich", "Europe/Berlin"], ["Frankfurt", "Europe/Berlin"], ["Hamburg", "Europe/Berlin"],
  ["Barcelona", "Europe/Madrid"], ["Milan", "Europe/Rome"], ["Geneva", "Europe/Zurich"],
  ["Manchester", "Europe/London"], ["Edinburgh", "Europe/London"], ["Saint Petersburg", "Europe/Moscow"],
  ["Canberra", "Australia/Sydney"], ["Wellington", "Pacific/Auckland"], ["Cape Town", "Africa/Johannesburg"],
  ["IST", "Asia/Kolkata"], ["PST", "America/Los_Angeles"], ["Pacific Time", "America/Los_Angeles"],
  ["EST", "America/New_York"], ["Eastern Time", "America/New_York"], ["CST", "America/Chicago"],
  ["Central Time", "America/Chicago"], ["MST", "America/Denver"], ["Mountain Time", "America/Denver"],
  ["JST", "Asia/Tokyo"], ["AEST", "Australia/Sydney"], ["BST", "Europe/London"], ["CET", "Europe/Paris"],
  ["Hawaii", "Pacific/Honolulu"], ["Alaska", "America/Anchorage"], ["Arizona", "America/Phoenix"],
  ["GMT", "UTC"], ["Coordinated Universal Time", "UTC"],
].map(([alias, zone]) => Object.freeze({ alias, zone, key: normalizeQuery(alias) })));

// Country names people type that the region names do not contain.
export const COUNTRY_ALIASES = Object.freeze({
  usa: "US", america: "US", "united states of america": "US", uk: "GB", britain: "GB", "great britain": "GB",
  england: "GB", scotland: "GB", wales: "GB", uae: "AE", emirates: "AE", korea: "KR", "south korea": "KR",
  holland: "NL", czechia: "CZ", russia: "RU", bharat: "IN", hindustan: "IN",
});

// Keyboard layouts that are not a country code.
const KEYBOARD_COUNTRY = Object.freeze({ uk: "GB", latam: "", ara: "", epo: "", brai: "", custom: "" });

/** The country of a locale ("en_IN.UTF-8", "pt-BR") or "" when it names none. */
export function localeRegion(locale) {
  const match = String(locale || "").match(/^[a-z]{2,3}[_-](?:[A-Za-z]{4}[_-])?([A-Za-z]{2})\b/);
  return match ? match[1].toUpperCase() : "";
}

/** The country of an XKB keyboard layout ("in", "us(intl)", "gb,us") or "" when it names none. */
export function keyboardRegion(keyboard) {
  const layout = String(keyboard || "").trim().toLowerCase().split(/[,(:+\s]/)[0];
  if (layout in KEYBOARD_COUNTRY) return KEYBOARD_COUNTRY[layout];
  return /^[a-z]{2}$/.test(layout) ? layout.toUpperCase() : "";
}

/**
 * The zone to offer before the person chooses: { zone, source } where source is "system" (the
 * computer's zone, when it is not UTC: someone set it), "geo" (where the computer roughly is:
 * SystemRpc.guessLocation's { timezone }), "locale" or "keyboard" (the main zone of that country),
 * or "none" (UTC, nothing better known).
 * `rows` is the zone table (listTimezones rows); without it only PRIMARY_ZONE countries resolve.
 */
export function suggestTimezone({ locale, keyboard, geo, current, rows } = {}) {
  const valid = zone => typeof zone === "string" && /^[A-Za-z_]+(\/[A-Za-z0-9_+\-]+)*$/.test(zone);
  if (valid(current) && !isUtcZone(current)) return { zone: canonicalZone(current), source: "system" };
  if (valid(geo?.timezone) && !isUtcZone(geo.timezone)) return { zone: canonicalZone(geo.timezone), source: "geo" };
  const fromLocale = localeRegion(locale), fromKeyboard = keyboardRegion(keyboard);
  // en_US is the default language; a keyboard for another country says more about where this is.
  const keyboardFirst = fromKeyboard && fromKeyboard !== fromLocale && (!fromLocale || fromLocale === "US");
  const candidates = keyboardFirst ? [[fromKeyboard, "keyboard"], [fromLocale, "locale"]] : [[fromLocale, "locale"], [fromKeyboard, "keyboard"]];
  for (const [country, source] of candidates) {
    const zone = zoneForCountry(country, rows);
    if (zone) return { zone, source };
  }
  return { zone: "UTC", source: "none" };
}

/** The main zone of a country: PRIMARY_ZONE, else its first zone in the table. */
export function zoneForCountry(country, rows) {
  if (!country) return "";
  if (PRIMARY_ZONE[country]) return PRIMARY_ZONE[country];
  return (rows || []).find(row => (row.countryCodes || [row.countryCode]).includes(country))?.zone || "";
}

/** Minutes east of UTC for a zone at a moment (works without "longOffset" support). */
export function offsetMinutes(zone, date = new Date()) {
  try {
    const parts = new Intl.DateTimeFormat("en-US", { timeZone: canonicalZone(zone) || "UTC", hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" }).formatToParts(date);
    const get = type => Number(parts.find(part => part.type === type)?.value);
    const asUtc = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour") % 24, get("minute"), get("second"));
    return Math.round((asUtc - Math.floor(date.getTime() / 1000) * 1000) / 60000);
  } catch {
    return 0;
  }
}

/** "UTC+5:30", "UTC-8", "UTC" for a zone at a moment. */
export function formatUtcOffset(zone, date = new Date()) {
  const minutes = offsetMinutes(zone, date);
  if (!minutes) return "UTC";
  const sign = minutes > 0 ? "+" : "-", abs = Math.abs(minutes);
  const hours = Math.floor(abs / 60), rest = abs % 60;
  return `UTC${sign}${hours}${rest ? `:${String(rest).padStart(2, "0")}` : ""}`;
}

/** The local time in a zone, in the UI language ("5:32 PM", "17:32"). */
export function formatLocalTime(zone, date = new Date(), locale = undefined) {
  try {
    return new Intl.DateTimeFormat(locale, { timeZone: canonicalZone(zone) || "UTC", hour: "numeric", minute: "2-digit" }).format(date);
  } catch {
    return "";
  }
}

function regionNamer(locale) {
  try { return new Intl.DisplayNames([locale || "en", "en"], { type: "region" }); } catch { /* engine without DisplayNames */ }
  try { return new Intl.DisplayNames(["en"], { type: "region" }); } catch { return null; }
}

function uiLocale() {
  const lang = globalThis.document?.documentElement?.lang || globalThis.navigator?.language || "en";
  return String(lang).replace("_", "-").split(".")[0] || "en";
}

/**
 * Search entries for the zone table, country names in `locale` (and in English, so "India" also
 * matches in a Hindi session). Without rows, the engine's zone list, by city only.
 */
export function buildTimezoneIndex(rows = [], { locale = "en", zones = null } = {}) {
  const local = regionNamer(locale), english = regionNamer("en");
  const name = (namer, code) => { try { return namer?.of(code) || ""; } catch { return ""; } };
  const source = rows?.length ? rows : (zones || globalThis.Intl?.supportedValuesOf?.("timeZone") || ["UTC"]).map(zone => ({ zone: canonicalZone(zone), countryCodes: [] }));
  const entries = new Map();
  for (const row of source) {
    const zone = canonicalZone(row.zone);
    if (!zone || entries.has(zone)) continue;
    const countries = [...(row.countryCodes || (row.countryCode ? [row.countryCode] : []))];
    const countryNames = countries.map(code => name(local, code) || code);
    const allNames = [...new Set([...countryNames, ...countries.map(code => name(english, code))].filter(Boolean))];
    const city = row.city || zone.split("/").pop().replaceAll("_", " ");
    entries.set(zone, {
      zone, city, countries, countryName: countryNames[0] || "",
      keys: { city: normalizeQuery(city), zone: normalizeQuery(zone), countries: allNames.map(normalizeQuery) },
    });
  }
  if (!entries.has("UTC")) entries.set("UTC", { zone: "UTC", city: "UTC", countries: [], countryName: "", keys: { city: "utc", zone: "utc", countries: [] } });
  const byCountry = new Map();
  for (const entry of entries.values()) for (const code of entry.countries) {
    if (!byCountry.has(code)) byCountry.set(code, []);
    byCountry.get(code).push(entry);
  }
  return { entries, byCountry, locale };
}

/** One entry for a zone, also for a zone missing from the index (a legacy or unusual name). */
export function entryFor(index, zone) {
  const name = canonicalZone(zone) || "UTC";
  return index?.entries?.get(name) || { zone: name, city: name.split("/").pop().replaceAll("_", " "), countries: [], countryName: "", keys: { city: normalizeQuery(name), zone: normalizeQuery(name), countries: [] } };
}

/** "India — Kolkata", "Singapore" (city and country the same), "Kolkata" (no country known). */
export function placeLabel(entry) {
  if (!entry) return "";
  if (!entry.countryName) return entry.city;
  if (normalizeQuery(entry.countryName) === normalizeQuery(entry.city)) return entry.countryName;
  return `${entry.countryName} — ${entry.city}`;
}

const ALIAS_TARGETS = new Set(CITY_ALIASES.map(item => item.zone));

/** A zone most people of its country use: its main zone, a familiar city's, or the only one. */
function wellKnown(index, entry) {
  if (!entry.countries.length) return false;
  return ALIAS_TARGETS.has(entry.zone) || entry.countries.some(code => PRIMARY_ZONE[code] === entry.zone || (index.byCountry.get(code) || []).length === 1);
}

const knownBonus = (index, entry) => (entry.countries.some(code => PRIMARY_ZONE[code] === entry.zone) ? 4 : wellKnown(index, entry) ? 3 : 0);

/** One zone per UTC offset in a country, the well-known one where there is a choice, west to east. */
export function countryZonesByOffset(index, country, { date = new Date(), limit = 8 } = {}) {
  const byOffset = new Map();
  for (const entry of index.byCountry.get(country) || []) {
    const offset = offsetMinutes(entry.zone, date);
    const prior = byOffset.get(offset);
    if (!prior || (!wellKnown(index, prior) && wellKnown(index, entry))) byOffset.set(offset, entry);
  }
  return [...byOffset.entries()].sort((a, b) => a[0] - b[0]).map(([, entry]) => entry).slice(0, limit);
}

const wordStarts = (text, q) => text.startsWith(q) || text.includes(` ${q}`);
const OFFSET_QUERY = /^(?:utc|gmt)?\s*([+\-−])\s*(\d{1,2})(?:\s*:?\s*(\d{2}))?$/;

/**
 * Matches for what the person typed, best first: [{ entry, score, alias }]. A city, a country
 * (all its zones), a familiar city or abbreviation from CITY_ALIASES, or an offset ("+5:30").
 */
export function searchTimezones(index, query, { limit = RESULT_MAX } = {}) {
  const q = normalizeQuery(query);
  if (!q || !index?.entries) return [];
  const found = new Map();
  const add = (entry, score, alias = "") => {
    if (!entry) return;
    const prior = found.get(entry.zone);
    if (!prior || prior.score < score) found.set(entry.zone, { entry, score, alias: alias || prior?.alias || "" });
  };
  const offset = String(query).trim().toLowerCase().replace(/\s+/g, "").match(OFFSET_QUERY);
  if (offset) {
    const wanted = (offset[1] === "+" ? 1 : -1) * (Number(offset[2]) * 60 + Number(offset[3] || 0));
    const now = new Date();
    for (const entry of index.entries.values()) if (offsetMinutes(entry.zone, now) === wanted) add(entry, 50);
  }
  for (const { alias, zone, key } of CITY_ALIASES) {
    const entry = index.entries.get(zone);
    if (key === q) add(entry, 95, alias);
    else if (q.length >= 2 && key.startsWith(q)) add(entry, 82, alias);
    else if (q.length >= 3 && wordStarts(key, q)) add(entry, 64, alias);
  }
  const aliasCountry = COUNTRY_ALIASES[q];
  if (aliasCountry) for (const entry of index.byCountry.get(aliasCountry) || []) add(entry, 94 + knownBonus(index, entry));
  for (const entry of index.entries.values()) {
    const { city, zone, countries } = entry.keys;
    // A country's main zone and one-zone countries' cities come first among equal matches
    // ("new" -> New York before New Salem).
    const known = knownBonus(index, entry);
    if (city === q) add(entry, 100 + known);
    else if (city.startsWith(q)) add(entry, 90 + known);
    else if (wordStarts(city, q)) add(entry, 70 + known);
    else if (q.length >= 3 && city.includes(q)) add(entry, 45 + known);
    else if (q.length >= 3 && zone.includes(q)) add(entry, 30 + known);
    if (countries.some(name => name === q)) add(entry, 96 + known);
    else if (countries.some(name => name.startsWith(q))) add(entry, 60 + known);
    else if (countries.some(name => wordStarts(name, q))) add(entry, 55 + known);
    else if (q.length >= 3 && countries.some(name => name.includes(q))) add(entry, 40 + known);
  }
  return [...found.values()]
    .sort((a, b) => b.score - a.score || a.entry.city.localeCompare(b.entry.city))
    .slice(0, limit);
}

// ── Zone table (one read per page) ──────────────────────────────────────────────────────────────

let tableRows = null;
let tablePromise = null;
const indexes = new Map();

/** The zone table rows once loaded, or null. */
export function cachedTimezoneTable() { return tableRows; }

/** Load the zone table through `rpc` (SystemRpc.listTimezones) once; [] when it cannot be read. */
export async function loadTimezoneTable(rpc) {
  if (tableRows) return tableRows;
  if (!tablePromise) {
    tablePromise = Promise.resolve()
      .then(() => (typeof rpc === "function" ? rpc("SystemRpc.listTimezones", {}) : null))
      .then(rows => {
        if (Array.isArray(rows) && rows.length) { tableRows = rows; indexes.clear(); }
        return tableRows || [];
      })
      .catch(error => { TimezonePickerLog.log.debug?.("timezone-table.unavailable", { code: error?.code }); return []; })
      .finally(() => { tablePromise = null; });
  }
  return tablePromise;
}

/** Test seam: forget the loaded table. */
export function resetTimezoneTable(rows = null) { tableRows = rows; tablePromise = null; indexes.clear(); }

/** The search index for the UI language (built once per language and table). */
export function timezoneIndex(locale = uiLocale()) {
  const key = `${locale}|${tableRows ? tableRows.length : 0}`;
  if (!indexes.has(key)) indexes.set(key, buildTimezoneIndex(tableRows || [], { locale }));
  return indexes.get(key);
}

/** "India — Kolkata" for a zone in the UI language, from the loaded table (city only before it loads). */
export function timezonePlace(zone, locale = uiLocale()) {
  return placeLabel(entryFor(timezoneIndex(locale), zone));
}

/** suggestTimezone with the zone table, loading it through `rpc` the first time. */
export async function suggestTimezoneFor({ rpc, ...input } = {}) {
  const rows = tableRows || await loadTimezoneTable(rpc);
  return suggestTimezone({ ...input, rows });
}

class TimezonePickerLog {
  static get log() { return this._log || (this._log = globalThis.window?.Logger ? new globalThis.window.Logger("OsTimezonePicker") : { debug() {}, warn() {} }); }
}

function readRecent() {
  try { return JSON.parse(globalThis.localStorage?.getItem(RECENT_KEY) || "[]").filter(zone => typeof zone === "string").slice(0, RECENT_MAX); } catch { return []; }
}

function rememberRecent(zone) {
  try { globalThis.localStorage?.setItem(RECENT_KEY, JSON.stringify([zone, ...readRecent().filter(item => item !== zone)].slice(0, RECENT_MAX))); } catch { /* storage unavailable */ }
}

// ── Rendering ───────────────────────────────────────────────────────────────────────────────────

/**
 * The picker's HTML. Options: idPrefix (ids `${idPrefix}-filter`, `-list`, `-change`), name (the
 * hidden form field, default "timezone"), suggested (mark the value "Suggested"), open (search
 * shown from the start), mode "add" (search only, for adding world clocks), popup (results float
 * under the field), className, summaryClass, placeholder, t. field: the current choice is one
 * select-like button (place, a muted detail and a chevron) that opens the search; the owner shows
 * "Suggested" next to its own label, and labelledBy names that label's id.
 */
export function renderTimezonePicker(value, options = {}) {
  const { idPrefix = "os-timezone", name = "timezone", suggested = false, suggestedFrom = "", open = false, mode = "choose", popup = false, className = "", summaryClass = "", field = false, labelledBy = "", emptyLabel = "", t: own = null } = options;
  const t = (key, replacements) => translate(key, replacements, own);
  const add = mode === "add";
  // Field look with emptyLabel and no zone yet: nothing is preselected; the field says emptyLabel
  // in the placeholder style and still opens the search (the installer).
  const unset = Boolean(field && !add && emptyLabel && !canonicalZone(value));
  const zone = unset ? "" : canonicalZone(value) || "UTC";
  const placeholder = options.placeholder || t("Type a city or country");
  return `<div class="os-tz ${popup ? "os-tz--popup" : ""} ${escapeHtml(className)}" data-os-timezone-picker data-id-prefix="${escapeHtml(idPrefix)}" data-mode="${add ? "add" : "choose"}" data-open="${open || add ? "true" : "false"}" data-value="${escapeHtml(zone)}" data-suggested="${suggested && !add ? "true" : "false"}" data-suggested-from="${escapeHtml(suggestedFrom)}"${field && !add ? ' data-field="true"' : ""}${unset ? ' data-unset="true"' : ""}>
    ${add ? "" : field ? `<input type="hidden" name="${escapeHtml(name)}" value="${escapeHtml(zone)}">
    <div class="os-tz-summary os-tz-summary--field">${fieldButtonHtml(idPrefix, labelledBy, summaryClass, unset ? { short: emptyLabel, detail: "", full: emptyLabel, empty: true } : fieldSummary(zone))}</div>` : `<input type="hidden" name="${escapeHtml(name)}" value="${escapeHtml(zone)}">
    <div class="os-tz-summary">
      <p class="os-tz-summary-text ${escapeHtml(summaryClass)}">${summaryHtml(zone, suggested, t, new Date(), suggestedFrom)}</p>
      <button type="button" class="os-tz-change" id="${escapeHtml(idPrefix)}-change" aria-expanded="${open ? "true" : "false"}" aria-label="${escapeHtml(t("Change time zone"))}" ${open ? "hidden" : ""}>${escapeHtml(t("Change"))}</button>
    </div>`}
    <div class="os-tz-search" ${open || add ? "" : "hidden"}>
      <div class="os-tz-field"><i class="bi bi-search" aria-hidden="true"></i>
        <input type="text" id="${escapeHtml(idPrefix)}-filter" class="os-tz-input" role="combobox" aria-expanded="false" aria-autocomplete="list" aria-controls="${escapeHtml(idPrefix)}-list" aria-label="${escapeHtml(placeholder)}" placeholder="${escapeHtml(placeholder)}" autocomplete="off" spellcheck="false" enterkeyhint="done">
      </div>
      <ul id="${escapeHtml(idPrefix)}-list" class="os-tz-list" role="listbox" aria-label="${escapeHtml(t("Time zones"))}" hidden></ul>
      <p class="os-tz-empty" hidden>${escapeHtml(t("No matching places. Try the country name or a big city near you."))}</p>
      <p class="os-tz-status" aria-live="polite"></p>
    </div>
  </div>`;
}

/** The field look's button: it is the picker's Change (same id and class). It shows a short value
 *  and a muted detail; the full text is its tooltip and, after the owner's label, its name. */
export function fieldButtonHtml(idPrefix, labelledBy, summaryClass, { short, detail, full, empty = false }) {
  const id = `${idPrefix}-change`;
  return `<button type="button" class="os-tz-change os-tz-select${empty ? " os-tz-select--empty" : ""}" id="${escapeHtml(id)}" aria-expanded="false" aria-haspopup="listbox" title="${escapeHtml(full)}" aria-label="${escapeHtml(full)}" ${labelledBy ? `aria-labelledby="${escapeHtml(labelledBy)} ${escapeHtml(id)}"` : ""}><span class="os-tz-summary-text ${escapeHtml(summaryClass)}">${fieldValueHtml({ short, detail })}</span><svg class="os-tz-select-chevron" viewBox="0 0 16 16" width="14" height="10" aria-hidden="true" focusable="false"><path d="m2 5 6 6 6-6" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg></button>`;
}

export function fieldValueHtml({ short, detail }) {
  return `<strong class="os-tz-place">${escapeHtml(short)}</strong>${detail ? `<span class="os-tz-meta">${escapeHtml(detail)}</span>` : ""}`;
}

/** Writes a field look's value, tooltip and name after a choice. */
export function updateFieldButton(button, value) {
  if (!button) return;
  const text = button.querySelector(".os-tz-summary-text");
  if (text) text.innerHTML = fieldValueHtml(value);
  button.classList?.toggle?.("os-tz-select--empty", Boolean(value.empty));
  button.title = value.full;
  button.setAttribute("aria-label", value.full);
}

/** The field look's value: the city, its local time, and "India — Kolkata · 9:28 AM · UTC+5:30" in full. */
function fieldSummary(zone, date = new Date()) {
  const time = formatLocalTime(zone, date);
  return { short: entryFor(timezoneIndex(), zone).city, detail: time, full: `${timezonePlace(zone)} · ${time} · ${formatUtcOffset(zone, date)}` };
}

function summaryHtml(zone, suggested, t, date = new Date(), from = "") {
  const place = timezonePlace(zone);
  return `<strong class="os-tz-place">${escapeHtml(place)}</strong>
    <span class="os-tz-meta">· ${escapeHtml(formatLocalTime(zone, date))} (${escapeHtml(formatUtcOffset(zone, date))})</span>
    ${suggested ? `<span class="os-tz-badge" title="${escapeHtml(from === "geo" ? t("Suggested from where this computer is. Change it if it is wrong.") : t("Suggested from your language and keyboard. Change it if it is wrong."))}">${escapeHtml(t("Suggested"))}</span>` : ""}`;
}

function optionHtml(entry, { id, active, current, alias, date }) {
  const country = entry.countryName && normalizeQuery(entry.countryName) !== normalizeQuery(entry.city) ? entry.countryName : "";
  return `<li role="option" id="${escapeHtml(id)}" class="os-tz-option${active ? " is-active" : ""}${current ? " is-current" : ""}" data-zone="${escapeHtml(entry.zone)}" aria-selected="${active ? "true" : "false"}">
    <span class="os-tz-option-main"><span class="os-tz-option-city">${escapeHtml(entry.city)}${alias && normalizeQuery(alias) !== normalizeQuery(entry.city) ? ` <span class="os-tz-option-alias">${escapeHtml(alias)}</span>` : ""}</span>${country ? `<span class="os-tz-option-country">${escapeHtml(country)}</span>` : ""}</span>
    <span class="os-tz-option-side"><span class="os-tz-option-time">${escapeHtml(formatLocalTime(entry.zone, date))}</span><span class="os-tz-option-offset">${escapeHtml(formatUtcOffset(entry.zone, date))}</span></span>
    ${current ? `<i class="bi bi-check2 os-tz-option-check" aria-hidden="true"></i>` : ""}
  </li>`;
}

/** The groups shown before anything is typed: suggestion, current choice, recent, rest of the country. */
export function defaultGroups(index, { value, suggestion = "", recent = [], t = translate } = {}) {
  const groups = [], used = new Set();
  const take = (label, zones) => {
    const items = zones.map(zone => canonicalZone(zone)).filter(zone => zone && !used.has(zone)).map(zone => entryFor(index, zone));
    items.forEach(entry => used.add(entry.zone));
    if (items.length) groups.push({ label, items });
  };
  if (suggestion) take(t("Suggested"), [suggestion]);
  if (value) take(t("Selected"), [value]);
  take(t("Recently used"), recent);
  const current = entryFor(index, value);
  for (const code of current.countries.slice(0, 1)) {
    const others = countryZonesByOffset(index, code).map(entry => entry.zone);
    if (others.length > 1) take(t("More in {country}", { country: current.countryName || code }), others);
  }
  return groups;
}

// ── Behaviour ───────────────────────────────────────────────────────────────────────────────────

/** One picker on the page; created by attachTimezonePicker. */
export class TimezonePickerController {
  get log() { return this._log || (this._log = globalThis.window?.Logger ? new globalThis.window.Logger(this.constructor.name) : { debug() {}, warn() {} }); }

  constructor(root, { onChange = () => {}, rpc = null, t = null, suggestion = "" } = {}) {
    this.root = root;
    this.onChange = onChange;
    this.ownT = t;
    this.prefix = root.dataset.idPrefix || "os-timezone";
    this.add = root.dataset.mode === "add";
    this.forcedOpen = root.dataset.open === "true";
    this.value = root.dataset.unset === "true" ? "" : root.dataset.value || "UTC";
    this.suggested = root.dataset.suggested === "true";
    this.suggestion = suggestion || (this.suggested ? this.value : "");
    this.input = root.querySelector(".os-tz-input");
    this.list = root.querySelector(".os-tz-list");
    this.empty = root.querySelector(".os-tz-empty");
    this.status = root.querySelector(".os-tz-status");
    this.search = root.querySelector(".os-tz-search");
    this.changeButton = root.querySelector(".os-tz-change");
    this.hidden = root.querySelector('input[type="hidden"]');
    this.items = [];
    this.active = -1;
    this.bind();
    if (!cachedTimezoneTable() && rpc) {
      loadTimezoneTable(rpc).then(() => this.refresh()).catch(error => this.log.debug?.("timezone-picker.refresh", { message: error?.message }));
    }
    this.clock = setInterval(() => {
      if (!this.root.isConnected) { clearInterval(this.clock); return; }
      this.refreshSummary();
    }, 30_000);
    this.clock?.unref?.();
    if (this.forcedOpen && !this.add) this.renderList();
  }

  t(key, replacements) { return translate(key, replacements, this.ownT); }

  bind() {
    this.changeButton?.addEventListener("click", () => this.open());
    if (!this.input) return;
    this.input.addEventListener("input", () => this.renderList());
    this.input.addEventListener("focus", () => { if (!this.add && !this.input.value) this.renderList(); });
    this.input.addEventListener("keydown", event => this.onKey(event));
    this.list?.addEventListener("mousedown", event => event.preventDefault());
    this.list?.addEventListener("click", event => {
      const option = event.target?.closest?.("[data-zone]");
      if (option) this.choose(option.dataset.zone);
    });
    this.root.addEventListener("focusout", event => {
      if (this.forcedOpen || this.add || this.root.contains(event.relatedTarget)) return;
      if (!this.input.value) this.close({ focus: false });
    });
  }

  /** Re-render after the table loads or the UI language changes. */
  refresh() {
    this.refreshSummary();
    if (this.search && !this.search.hidden && (this.input?.value || !this.add)) this.renderList();
  }

  refreshSummary() {
    if (this.root.dataset.field === "true") return updateFieldButton(this.changeButton, fieldSummary(this.value));
    const text = this.root.querySelector(".os-tz-summary-text");
    if (text) text.innerHTML = summaryHtml(this.value, this.suggested, (k, r) => this.t(k, r), new Date(), this.root.dataset.suggestedFrom || "");
  }

  /** A suggestion that arrived later (SystemRpc.guessLocation): listed first under "Suggested",
   *  never chosen for the person. */
  setSuggestion(zone) {
    this.suggestion = canonicalZone(zone) || "";
    if (this.search && !this.search.hidden && !this.input?.value) this.renderList();
  }

  open() {
    if (!this.search) return;
    this.search.hidden = false;
    if (this.changeButton) { this.changeButton.hidden = true; this.changeButton.setAttribute("aria-expanded", "true"); }
    this.renderList();
    this.input?.focus();
  }

  close({ focus = true } = {}) {
    if (this.forcedOpen || this.add || !this.search) return;
    if (this.input) this.input.value = "";
    this.setItems([]);
    this.search.hidden = true;
    if (this.changeButton) { this.changeButton.hidden = false; this.changeButton.setAttribute("aria-expanded", "false"); if (focus) this.changeButton.focus(); }
  }

  /** What the list shows now: matches for the query, or the short default groups. */
  renderList() {
    if (!this.list) return;
    const index = timezoneIndex();
    const query = this.input?.value || "";
    let groups;
    if (query.trim()) {
      const matches = searchTimezones(index, query);
      groups = matches.length ? [{ label: "", items: matches.map(match => match.entry), aliases: new Map(matches.map(match => [match.entry.zone, match.alias])) }] : [];
      if (this.empty) this.empty.hidden = matches.length > 0;
      if (this.status) this.status.textContent = this.t("Places found: {count}", { count: matches.length });
    } else {
      groups = this.add ? [] : defaultGroups(index, { value: this.value, suggestion: this.suggestion, recent: readRecent(), t: (k, r) => this.t(k, r) });
      if (this.empty) this.empty.hidden = true;
      if (this.status) this.status.textContent = "";
    }
    this.renderGroups(groups, query.trim() ? 0 : -1);
  }

  renderGroups(groups, active) {
    const date = new Date();
    const items = [];
    let html = "";
    groups.forEach((group, g) => {
      if (group.label) html += `<li role="presentation" class="os-tz-group" id="${escapeHtml(this.prefix)}-group-${g}">${escapeHtml(group.label)}</li>`;
      for (const entry of group.items) {
        const i = items.length;
        items.push(entry.zone);
        html += optionHtml(entry, { id: `${this.prefix}-option-${i}`, active: i === active, current: entry.zone === this.value, alias: group.aliases?.get(entry.zone) || "", date });
      }
    });
    this.list.innerHTML = html;
    this.setItems(items, active);
  }

  setItems(items, active = -1) {
    this.items = items;
    this.list.hidden = items.length === 0;
    this.input?.setAttribute?.("aria-expanded", items.length ? "true" : "false");
    if (!items.length && this.list) this.list.innerHTML = "";
    this.setActive(items.length ? active : -1);
  }

  setActive(index) {
    this.active = index;
    this.list?.querySelectorAll?.("[role=option]").forEach((option, i) => {
      option.classList?.toggle?.("is-active", i === index);
      option.setAttribute?.("aria-selected", i === index ? "true" : "false");
    });
    if (index >= 0) {
      const id = `${this.prefix}-option-${index}`;
      this.input?.setAttribute?.("aria-activedescendant", id);
      this.list?.querySelector?.(`#${globalThis.CSS?.escape ? globalThis.CSS.escape(id) : id}`)?.scrollIntoView?.({ block: "nearest" });
    } else {
      this.input?.removeAttribute?.("aria-activedescendant");
    }
  }

  onKey(event) {
    const count = this.items.length;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      if (!count) { this.renderList(); return; }
      event.preventDefault();
      const step = event.key === "ArrowDown" ? 1 : -1;
      this.setActive(this.active < 0 ? (step > 0 ? 0 : count - 1) : (this.active + step + count) % count);
      return;
    }
    // Home/End go to the first/last place while moving through the list (an option is active, or
    // the search is empty); while typing they move the caret in the search as usual.
    if ((event.key === "Home" || event.key === "End") && !event.shiftKey && !event.ctrlKey && count && (this.active >= 0 || !this.input.value)) {
      event.preventDefault();
      this.setActive(event.key === "Home" ? 0 : count - 1);
      return;
    }
    if (event.key === "Enter") {
      // The choice is applied in this same event, before a surrounding form's submit (the
      // installer's Done) reads it: Enter after typing picks the highlighted place and goes on.
      const zone = this.items[this.active >= 0 ? this.active : 0];
      if (zone && (this.active >= 0 || this.input.value.trim())) this.choose(zone);
      return;
    }
    if (event.key === "Escape") {
      if (this.input.value) {
        event.preventDefault(); event.stopPropagation();
        this.input.value = "";
        this.renderList();
      } else if (!this.forcedOpen && !this.add) {
        event.preventDefault(); event.stopPropagation();
        this.close();
      }
    }
  }

  /** Apply a zone: the summary, the hidden field, recent list and the owner's onChange. */
  choose(zone) {
    const value = canonicalZone(zone);
    if (!value) return;
    if (this.add) {
      this.input.value = "";
      this.setItems([]);
      this.onChange(value);
      return;
    }
    this.value = value;
    this.suggested = false;
    this.root.dataset.value = value;
    this.root.dataset.suggested = "false";
    delete this.root.dataset.unset;
    if (this.hidden) this.hidden.value = value;
    rememberRecent(value);
    this.refreshSummary();
    if (this.status) this.status.textContent = this.t("Time zone set to {place}", { place: timezonePlace(value) });
    this.onChange(value);
    if (this.forcedOpen) {
      this.input.value = "";
      this.renderList();
    } else {
      this.close();
    }
  }
}

/** Wire up every picker under `root`; returns the controllers. Adds the shared styles once. */
export function attachTimezonePicker(root, options = {}) {
  installTimezonePickerStyles();
  const pickers = root?.matches?.("[data-os-timezone-picker]") ? [root] : [...(root?.querySelectorAll?.("[data-os-timezone-picker]") || [])];
  return pickers.map(element => new TimezonePickerController(element, options));
}

export function installTimezonePickerStyles(doc = globalThis.document) {
  if (!doc?.head || doc.getElementById?.(STYLE_ID)) return;
  const style = doc.createElement("style");
  style.id = STYLE_ID;
  style.textContent = OS_TIMEZONE_PICKER_STYLES;
  doc.head.appendChild(style);
}

export const OS_TIMEZONE_PICKER_STYLES = `
  .os-tz { position: relative; display: grid; gap: 10px; min-inline-size: 0; }
  .os-tz-summary { display: flex; align-items: center; flex-wrap: wrap; gap: 8px 12px; min-inline-size: 0; }
  .os-tz-summary-text { margin: 0; flex: 1 1 14em; min-inline-size: 0; display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 8px; color: var(--os-text-primary, var(--bs-body-color)); }
  .os-tz-place { font-weight: 600; overflow-wrap: anywhere; }
  .os-tz-meta { color: var(--os-text-secondary, var(--bs-secondary-color)); font-variant-numeric: tabular-nums; }
  .os-tz-badge { display: inline-flex; align-items: center; padding-block: 2px; padding-inline: 8px; border-radius: var(--os-radius-pill, 999px); font-size: var(--os-text-xs, 12px); font-weight: 600;
    background: color-mix(in srgb, var(--os-accent, var(--bs-primary)) 16%, transparent); color: var(--os-accent, var(--bs-primary)); }
  .os-tz-change { flex: none; min-block-size: 36px; padding-inline: 14px; border-radius: var(--os-radius-md, 10px); border: 1px solid var(--os-border-color, var(--bs-border-color));
    background: var(--os-surface-2, var(--bs-tertiary-bg)); color: var(--os-text-primary, var(--bs-body-color)); font: inherit; cursor: pointer; transition: background var(--os-motion-duration-fast, .12s), transform var(--os-motion-duration-fast, .08s), box-shadow var(--os-motion-duration-fast, .12s); }
  .os-tz-change:hover { background: var(--os-surface-3, color-mix(in srgb, var(--bs-body-color) 10%, var(--bs-body-bg))); }
  .os-tz-change:active { transform: scale(.97); }
  .os-tz-change:focus-visible { outline: none; box-shadow: var(--os-focus-ring, 0 0 0 3px color-mix(in srgb, var(--bs-primary) 45%, transparent)); }
  .os-tz-search { position: relative; display: grid; gap: 8px; min-inline-size: 0; }
  .os-tz-search[hidden] { display: none; }
  .os-tz-field { position: relative; display: flex; align-items: center; }
  .os-tz-field > .bi { position: absolute; inset-inline-start: 14px; color: var(--os-text-secondary, var(--bs-secondary-color)); pointer-events: none; }
  .os-tz-input { inline-size: 100%; box-sizing: border-box; min-block-size: var(--os-field-height); padding-inline: 40px 14px; border-radius: var(--os-field-radius);
    border: 1px solid var(--os-border-color, var(--bs-border-color)); background: color-mix(in srgb, var(--bs-body-color) 6%, var(--bs-body-bg)); color: var(--os-text-primary, var(--bs-body-color)); font: inherit; transition: border-color var(--os-motion-duration-fast, .12s), box-shadow var(--os-motion-duration-fast, .12s); }
  .os-tz-input:hover { border-color: color-mix(in srgb, var(--os-accent, var(--bs-primary)) 50%, var(--bs-border-color)); }
  .os-tz-input:focus-visible, .os-tz-input:focus { outline: none; border-color: var(--os-accent, var(--bs-primary)); box-shadow: var(--os-focus-ring, 0 0 0 3px color-mix(in srgb, var(--bs-primary) 45%, transparent)); }
  .os-tz-list { list-style: none; margin: 0; padding: 4px; max-block-size: min(340px, 48vh); overflow-y: auto; overscroll-behavior: contain; border-radius: var(--os-radius-md, 10px);
    border: 1px solid var(--os-border-color, var(--bs-border-color)); background: var(--os-surface-1, var(--bs-body-bg)); }
  .os-tz-list[hidden] { display: none; }
  .os-tz--popup .os-tz-list { position: absolute; inset-inline: 0; inset-block-start: calc(100% + 4px); z-index: 100; box-shadow: var(--os-shadow-lg); }
  .os-tz-group { padding-block: 8px 4px; padding-inline: 10px; font-size: var(--os-text-xs, 12px); font-weight: 600; letter-spacing: .02em; color: var(--os-text-secondary, var(--bs-secondary-color)); }
  .os-tz-option { display: flex; align-items: center; gap: 12px; padding-block: 8px; padding-inline: 10px; border-radius: var(--os-radius-sm, 8px); cursor: pointer; transition: background var(--os-motion-duration-fast, .1s); }
  .os-tz-option:hover { background: color-mix(in srgb, var(--bs-body-color) 7%, transparent); }
  .os-tz-option.is-active { background: color-mix(in srgb, var(--os-accent, var(--bs-primary)) 18%, transparent); box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--os-accent, var(--bs-primary)) 55%, transparent); }
  .os-tz-option:active { transform: scale(.995); }
  .os-tz-option-main { flex: 1 1 auto; min-inline-size: 0; display: flex; flex-direction: column; }
  .os-tz-option-city { font-weight: 600; overflow-wrap: anywhere; }
  .os-tz-option-alias { font-weight: 400; color: var(--os-text-secondary, var(--bs-secondary-color)); }
  .os-tz-option-country { font-size: var(--os-text-sm, 13px); color: var(--os-text-secondary, var(--bs-secondary-color)); }
  .os-tz-option-side { flex: none; display: flex; flex-direction: column; align-items: end; font-variant-numeric: tabular-nums; }
  .os-tz-option-time { font-weight: 500; }
  .os-tz-option-offset { font-size: var(--os-text-xs, 12px); color: var(--os-text-secondary, var(--bs-secondary-color)); direction: ltr; }
  .os-tz-option-check { flex: none; color: var(--os-accent, var(--bs-primary)); }
  .os-tz-empty { margin: 0; padding: 16px; text-align: center; color: var(--os-text-secondary, var(--bs-secondary-color)); border: 1px dashed var(--os-border-color, var(--bs-border-color)); border-radius: var(--os-radius-md, 10px); }
  .os-tz-status { position: absolute; inline-size: 1px; block-size: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; margin: 0; }
  .os-tz-change.os-tz-select { display: flex; align-items: center; gap: 10px; inline-size: 100%; min-block-size: 44px; box-sizing: border-box; padding-inline: 14px 12px; text-align: start;
    background: color-mix(in srgb, var(--bs-body-color) 6%, var(--bs-body-bg)); }
  .os-tz-change.os-tz-select:active { transform: none; }
  .os-tz-change.os-tz-select[hidden] { display: none; }
  /* Inside: the value takes the room left (never under the detail), the detail follows it at the
     end, then the chevron with its own space. */
  .os-tz-select .os-tz-summary-text { flex: 1 1 0; min-inline-size: 0; display: flex; flex-wrap: nowrap; align-items: baseline; gap: 12px; overflow: hidden; white-space: nowrap; }
  .os-tz-select .os-tz-place { flex: 0 1 auto; min-inline-size: 0; overflow: hidden; text-overflow: ellipsis; font-weight: 500; overflow-wrap: normal; }
  .os-tz-select .os-tz-meta { flex: 0 0 auto; margin-inline-start: auto; font-size: var(--os-text-sm, 13px); }
  .os-tz-select--empty .os-tz-place { color: var(--bs-secondary-color); font-weight: 400; }
  .os-tz-select-chevron { flex: 0 0 auto; margin-inline-start: 2px; color: var(--os-text-secondary, var(--bs-secondary-color)); }
  .os-tz-summary--field:has(> .os-tz-select[hidden]) { display: none; }
  @media (max-width: 420px) { .os-tz-option-side { flex-direction: row; gap: 6px; } .os-tz-option { flex-wrap: wrap; } }
  @media (prefers-reduced-motion: reduce) { .os-tz-change, .os-tz-input, .os-tz-option { transition: none; } .os-tz-option:active, .os-tz-change:active { transform: none; } }
`;
