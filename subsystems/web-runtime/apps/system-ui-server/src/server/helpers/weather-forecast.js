// The weather for a place and days, from the OS weather source (helpers/weather-source.js, the same
// source as the desktop's Clock & Weather widget). 2026-12-10 default s05: "tell me the weather for the
// weekend" went to a web search, and the reply said only "sunny" (or dropped it). This answers with
// each day's sky, high and low, and chance of rain, in words a reply can use as they are.
// Plain functions; the weather source is passed in, so they are tested without the network.

const WMO = new Map([
  [0, "clear"], [1, "mostly clear"], [2, "partly cloudy"], [3, "overcast"], [45, "fog"], [48, "freezing fog"],
  [51, "light drizzle"], [53, "drizzle"], [55, "heavy drizzle"], [56, "freezing drizzle"], [57, "freezing drizzle"],
  [61, "light rain"], [63, "rain"], [65, "heavy rain"], [66, "freezing rain"], [67, "freezing rain"],
  [71, "light snow"], [73, "snow"], [75, "heavy snow"], [77, "snow grains"],
  [80, "light showers"], [81, "showers"], [82, "heavy showers"], [85, "snow showers"], [86, "heavy snow showers"],
  [95, "thunderstorms"], [96, "thunderstorms with hail"], [99, "thunderstorms with hail"],
]);
const DAY_NAMES = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];

/** Words for a WMO weather code. */
export function skyWords(code) {
  return WMO.get(Number(code)) || "mixed";
}

/** The day's weekday (0 = Sunday) of a YYYY-MM-DD date, in no particular time zone. */
function weekdayOf(date) {
  return new Date(`${date}T12:00:00Z`).getUTCDay();
}

/**
 * The days `when` names among the forecast's dates: "weekend" (Saturday and Sunday), "today",
 * "tomorrow", a weekday name, or a YYYY-MM-DD date; anything else (or nothing) is every day given.
 */
export function pickDays(dates, when = "") {
  const w = String(when || "").trim().toLowerCase();
  if (!w) return dates;
  if (/week-?end/u.test(w)) {
    const sat = dates.findIndex((d) => weekdayOf(d) === 6);
    const sun = dates.findIndex((d, i) => weekdayOf(d) === 0 && (sat < 0 || i > sat));
    const picked = [sat, sun].filter((i) => i >= 0).map((i) => dates[i]);
    return picked.length ? picked : dates;
  }
  if (w === "today") return dates.slice(0, 1);
  if (w === "tomorrow") return dates.slice(1, 2);
  if (/^\d{4}-\d{2}-\d{2}$/u.test(w)) return dates.filter((d) => d === w);
  const day = DAY_NAMES.findIndex((name) => w.startsWith(name.slice(0, 3)));
  if (day >= 0) return dates.filter((d) => weekdayOf(d) === day).slice(0, 1);
  return dates;
}

/** One line per day: "Saturday 13 Dec: light rain, 24°/17°C, rain 60%". */
export function describeDay(day) {
  const date = new Date(`${day.date}T12:00:00Z`);
  const name = date.toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "short", timeZone: "UTC" }).replace(",", "");
  const temps = Number.isFinite(day.highC) && Number.isFinite(day.lowC) ? `, ${Math.round(day.highC)}°/${Math.round(day.lowC)}°C` : "";
  const rain = Number.isFinite(day.rainChance) ? `, rain ${Math.round(day.rainChance)}%` : "";
  return `${name}: ${day.sky}${temps}${rain}`;
}

/** The forecast as said aloud: "Saturday light drizzle, 29°; Sunday heavy drizzle, 29°, 69% chance of rain". */
export function sayDays(days) {
  return days.map((day) => {
    const name = new Date(`${day.date}T12:00:00Z`).toLocaleDateString("en-GB", { weekday: "long", timeZone: "UTC" });
    const high = Number.isFinite(day.highC) ? `, ${Math.round(day.highC)}°` : "";
    const rain = Number.isFinite(day.rainChance) && day.rainChance >= 40 ? `, ${Math.round(day.rainChance)}% chance of rain` : "";
    return `${name} ${day.sky}${high}${rain}`;
  }).join("; ");
}

/** The days of an Open-Meteo daily forecast response, picked by `when`. */
export function forecastDays(data, when = "") {
  const daily = data?.daily;
  const dates = Array.isArray(daily?.time) ? daily.time : [];
  const index = new Map(dates.map((d, i) => [d, i]));
  return pickDays(dates, when).map((date) => {
    const i = index.get(date);
    return {
      date,
      sky: skyWords(daily.weather_code?.[i]),
      highC: Number(daily.temperature_2m_max?.[i]),
      lowC: Number(daily.temperature_2m_min?.[i]),
      rainChance: daily.precipitation_probability_max?.[i] == null ? null : Number(daily.precipitation_probability_max[i]),
    };
  });
}

/** The daily fields a forecast reads. */
export const FORECAST_DAILY = ["weather_code", "temperature_2m_max", "temperature_2m_min", "precipitation_probability_max"];

/** The desktop's own weather place: the Clock & Weather widget's (desktop-canvas settings). */
export function desktopPlace(canvas, timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone) {
  const clock = (Array.isArray(canvas?.widgets) ? canvas.widgets : []).find((w) => w?.type === "clock" && w.showWeather !== false
    && Number.isFinite(Number(w.latitude)) && Number.isFinite(Number(w.longitude)) && (w.latitude || w.longitude));
  // The place every clock widget used to start with was chosen by nobody (DesktopWidgetModel.js, clockWeatherPlace).
  if (Number(clock?.latitude) === 12.9716 && Number(clock?.longitude) === 77.5946 && !["Asia/Kolkata", "Asia/Calcutta"].includes(timeZone)) return null;
  return clock ? { latitude: Number(clock.latitude), longitude: Number(clock.longitude), location: String(clock.location || "") } : null;
}

/**
 * The forecast for `place` (a town's name; else the desktop's weather place; else the time
 * zone's city) on the days `when` names.
 * @param {{ place?: string, when?: string, source: import("./weather-source.js").WeatherSource, desktop?: object|null, timeZone?: string }} input
 */
export async function weatherForecast({ place = "", when = "", source, desktop = null, timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone }) {
  let where = null;
  const named = String(place || "").trim();
  if (named || !desktop) {
    const found = named ? await source.geocode(named) : await source.placeOfZone(timeZone);
    if (!found) throw Object.assign(new Error(named ? `No place called "${named}" was found.` : "No place is known for the weather. Name one, or choose it in the desktop's Clock & Weather widget."), { code: "PLACE_NOT_FOUND" });
    where = { latitude: found.latitude, longitude: found.longitude, location: [found.name, found.admin1, found.country].filter(Boolean).join(", ") };
  } else {
    where = desktop;
  }
  const data = await source.forecast({ ...where, daily: FORECAST_DAILY, forecastDays: 10 });
  const days = forecastDays(data, when);
  if (!days.length) throw Object.assign(new Error("The forecast has no days for that."), { code: "NO_FORECAST" });
  return { ok: true, place: where.location, days, text: days.map(describeDay).join("; "), say: sayDays(days), source: "Open-Meteo" };
}
