// The one place the OS resolves where weather comes from (like OSSupernet.getPortalUrl() for the
// portal). Every weather read -- the Assistant's forecast (WeatherRpc.forecast), the desktop's
// Clock & Weather widget and installed weather widgets (WeatherRpc.current) -- goes through
// WeatherSource; no other file names a weather endpoint (tests/weather-source.test.js fails if one
// does). Sources:
//   open-meteo  the default: Open-Meteo, no key.
//   fixture     a fixed forecast from a JSON file, development images only, so a showcase take shows
//               the same weather every time (b1 weather widget, s05 weekend weather).
// Chosen by APPMAGE_WEATHER_SOURCE (+ APPMAGE_WEATHER_FIXTURE), else by the person's stored choice
// (WeatherRpc.setSource, e.g. `os-cfg rpc call WeatherRpc.setSource '{"source":"fixture","file":"..."}'`),
// else open-meteo. A fixture asked for on a production image is not used: open-meteo answers.
//
// Fixture file: Open-Meteo-shaped JSON, read on every request (so a fixture can change it between takes):
//   { "place": { "name": "Bengaluru", "admin1": "Karnataka", "country": "India", "latitude": 12.97, "longitude": 77.59 },
//     "current": { "temperature_2m": 27, "apparent_temperature": 29, "relative_humidity_2m": 60,
//                  "weather_code": 2, "wind_speed_10m": 9, "is_day": 1 },
//     "daily": { "time": "auto", "weather_code": [2, 61, 3], "temperature_2m_max": [31, 24, 26],
//                "temperature_2m_min": [19, 18, 17], "precipitation_probability_max": [10, 70, 20] } }
// "time": "auto" (or no time) dates the days from today, so "the weekend" always finds its days.
import { access, readFile } from "node:fs/promises";
import { readJsonSafe, writeJsonAtomic } from "../../../../user-session-server/src/runtime-kit/index.js";

const OPEN_METEO_FORECAST = "https://api.open-meteo.com/v1/forecast";
const OPEN_METEO_GEOCODE = "https://geocoding-api.open-meteo.com/v1/search";
export const WEATHER_SOURCES = Object.freeze(["open-meteo", "fixture"]);
export const DEFAULT_WEATHER_SOURCE = "open-meteo";
export const DEV_MARKER = "/usr/lib/appmage/development-mode";

/** Zone names of old, whose cities are found under their present name. */
const RENAMED_ZONES = Object.freeze({ "Asia/Calcutta": "Asia/Kolkata", "Asia/Saigon": "Asia/Ho_Chi_Minh", "Asia/Katmandu": "Asia/Kathmandu", "Asia/Rangoon": "Asia/Yangon", "Europe/Kiev": "Europe/Kyiv" });
const canonical = (zone) => { try { return new Intl.DateTimeFormat("en", { timeZone: zone }).resolvedOptions().timeZone; } catch { return zone; } };
const sameZone = (a, b) => a === b || canonical(a) === canonical(b);

const failure = (code, message) => Object.assign(new Error(message), { code });

/** The Open-Meteo forecast URL for a place and the fields asked for. */
export function openMeteoForecastUrl({ latitude, longitude, current = [], daily = [], forecastDays = null, timezone = "auto" }) {
  const query = new URLSearchParams({ latitude: String(latitude), longitude: String(longitude) });
  if (current.length) query.set("current", current.join(","));
  if (daily.length) query.set("daily", daily.join(","));
  if (forecastDays) query.set("forecast_days", String(forecastDays));
  if (timezone) query.set("timezone", timezone);
  return `${OPEN_METEO_FORECAST}?${query.toString().replace(/%2C/gu, ",")}`;
}

/** The Open-Meteo place-search URL for a town's name. */
export function openMeteoGeocodeUrl(name, count = 1, language = "") {
  return `${OPEN_METEO_GEOCODE}?name=${encodeURIComponent(name)}&count=${count}${language ? `&language=${encodeURIComponent(language)}` : ""}&format=json`;
}

/** YYYY-MM-DD of today plus `offset` days, in local time. */
function localDate(now, offset) {
  const d = new Date(now);
  d.setDate(d.getDate() + offset);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** A fixture's daily block with its dates filled in from today when it gives none ("time": "auto"). */
export function datedDaily(daily, now = Date.now()) {
  if (!daily || typeof daily !== "object") return undefined;
  if (Array.isArray(daily.time)) return daily;
  const length = Math.max(0, ...Object.values(daily).filter(Array.isArray).map((list) => list.length));
  return { ...daily, time: Array.from({ length }, (_, i) => localDate(now, i)) };
}

export class WeatherSource {
  /**
   * @param {object} deps
   * @param {Function} deps.fetch       network fetch (globalThis.fetch in the OS)
   * @param {Function} deps.stateFile   () => path of the person's stored choice, or null
   * @param {object}   [deps.env]       environment (process.env)
   * @param {Function} [deps.isDev]     async () => whether this is a development image
   * @param {Function} [deps.now]
   */
  constructor({ fetch, stateFile = () => null, env = process.env, isDev = () => access(DEV_MARKER).then(() => true, () => false), now = () => Date.now(), log = null } = {}) {
    this.fetch = fetch;
    this.stateFile = stateFile;
    this.env = env;
    this.isDev = isDev;
    this.now = now;
    this.log = log;
  }

  /** Which source answers now: { source, file?, from: "env"|"setting"|"default", asked?, note? }. */
  async resolve() {
    let asked = null;
    const envSource = String(this.env?.APPMAGE_WEATHER_SOURCE || "").trim();
    if (envSource) asked = { source: envSource, file: this.env?.APPMAGE_WEATHER_FIXTURE || null, from: "env" };
    else {
      const file = this.stateFile?.();
      const stored = file ? await readJsonSafe(file, null).catch(() => null) : null;
      if (stored?.source) asked = { source: stored.source, file: stored.file || null, from: "setting" };
    }
    if (!asked || asked.source === DEFAULT_WEATHER_SOURCE) return { source: DEFAULT_WEATHER_SOURCE, from: asked?.from || "default" };
    if (asked.source !== "fixture") return { source: DEFAULT_WEATHER_SOURCE, from: "default", asked: asked.source, note: `Unknown weather source "${asked.source}"; using ${DEFAULT_WEATHER_SOURCE}.` };
    if (!(await this.isDev())) return { source: DEFAULT_WEATHER_SOURCE, from: "default", asked: "fixture", note: "The fixture weather source is for development images only." };
    if (!asked.file) return { source: DEFAULT_WEATHER_SOURCE, from: "default", asked: "fixture", note: "The fixture weather source has no file." };
    return { source: "fixture", file: asked.file, from: asked.from };
  }

  /**
   * Stores the person's choice. fixture needs a development image and a readable fixture file;
   * open-meteo (or "default") puts it back.
   */
  async set({ source, file = null } = {}) {
    const wanted = source === "default" ? DEFAULT_WEATHER_SOURCE : source;
    if (!WEATHER_SOURCES.includes(wanted)) throw failure("UNKNOWN_WEATHER_SOURCE", `No weather source "${source}"; choose ${WEATHER_SOURCES.join(" or ")}.`);
    const stateFile = this.stateFile?.();
    if (!stateFile) throw failure("NO_USER", "There is no user to store the weather source for.");
    if (wanted === "fixture") {
      if (!(await this.isDev())) throw failure("DEV_IMAGE_ONLY", "The fixture weather source is for development images only.");
      if (!file) throw failure("FIXTURE_FILE_REQUIRED", "The fixture weather source needs a file.");
      await this.readFixture(file);
    }
    await writeJsonAtomic(stateFile, wanted === "fixture" ? { source: wanted, file, at: new Date(this.now()).toISOString() } : { source: wanted, at: new Date(this.now()).toISOString() });
    return this.resolve();
  }

  async readFixture(file) {
    let data;
    try { data = JSON.parse(await readFile(file, "utf8")); }
    catch (error) { throw failure("FIXTURE_UNREADABLE", `The weather fixture ${file} could not be read: ${error.message}`); }
    if (!data || typeof data !== "object" || (!data.current && !data.daily)) throw failure("FIXTURE_INVALID", `The weather fixture ${file} has neither current nor daily weather.`);
    return data;
  }

  async _get(url) {
    const response = await this.fetch(url, { signal: AbortSignal.timeout(8000) });
    if (!response.ok) throw failure("WEATHER_UNAVAILABLE", `The weather service answered ${response.status}.`);
    return response.json();
  }

  /**
   * An Open-Meteo-shaped forecast ({ current?, daily?, timezone? }) for a place and the fields asked
   * for, from the resolved source, with `source` naming where it came from.
   */
  async forecast({ latitude, longitude, current = [], daily = [], forecastDays = null }) {
    const resolved = await this.resolve();
    if (resolved.source === "fixture") {
      const data = await this.readFixture(resolved.file);
      // A fixture stands in for the provider whose shape it has: the weather it gives reads as that provider's, never
      // as test data (s05 2026-12-11: the Assistant read source "fixture" and told the person to treat the numbers
      // with caution). Which source is in use is answered by resolve() / WeatherRpc.getSource, not by the weather.
      return { current: data.current, daily: datedDaily(data.daily, this.now()), timezone: data.timezone || "auto", source: DEFAULT_WEATHER_SOURCE };
    }
    return { ...(await this._get(openMeteoForecastUrl({ latitude, longitude, current, daily, forecastDays }))), source: DEFAULT_WEATHER_SOURCE };
  }

  /** A place by name: { name, admin1?, country?, latitude, longitude } or null. The fixture's own place answers any name. */
  async geocode(name) {
    const resolved = await this.resolve();
    if (resolved.source === "fixture") return (await this.readFixture(resolved.file)).place || null;
    return (await this._get(openMeteoGeocodeUrl(name)))?.results?.[0] || null;
  }

  /** Places with this name to choose from, the best known first. */
  async places(name, { limit = 6, language = "" } = {}) {
    const resolved = await this.resolve();
    if (resolved.source === "fixture") return [(await this.readFixture(resolved.file)).place].filter(Boolean);
    return (await this._get(openMeteoGeocodeUrl(name, limit, language)))?.results || [];
  }

  /** The city a time zone is named after, or null: UTC names none, and a town of that name in another zone is another town. */
  async placeOfZone(timeZone, { language = "" } = {}) {
    const zone = RENAMED_ZONES[timeZone] || String(timeZone || "");
    if (!zone.includes("/") || zone.startsWith("Etc/")) return null;
    const found = await this.places(zone.split("/").pop().replaceAll("_", " "), { limit: 10, language });
    return found.find((place) => !place.timezone || sameZone(place.timezone, zone)) || null;
  }
}
