// The weather, for the Assistant and the desktop (2026-12-10 default s05; see helpers/weather-forecast.js).
// Every read goes through the one weather source (helpers/weather-source.js): Open-Meteo by default,
// a fixed fixture forecast on development images when chosen (showcase takes). The desktop's widgets
// read WeatherRpc.current instead of calling a weather service themselves.
import path from "node:path";
import { BaseRpc, rpcMethod, z } from "../../../../user-session-server/src/runtime-kit/index.js";
import { weatherForecast, desktopPlace } from "../helpers/weather-forecast.js";
import { WeatherSource, WEATHER_SOURCES } from "../helpers/weather-source.js";

/** What the desktop's weather widgets show: now, and today's high and low. */
const CURRENT_FIELDS = ["temperature_2m", "apparent_temperature", "relative_humidity_2m", "weather_code", "wind_speed_10m", "is_day"];
const TODAY_FIELDS = ["temperature_2m_max", "temperature_2m_min"];

export default class WeatherRpc extends BaseRpc {
  /** The one weather source, kept for this session. */
  async weatherSource() {
    if (this._source) return this._source;
    const config = await this.appServer.getService("OSConfigurationService").catch(() => null);
    this._source = new WeatherSource({
      fetch: (...args) => globalThis.fetch(...args),
      stateFile: () => {
        try { return config ? path.join(config.getCurrentUserConfigDir(), "weather-source.json") : null; } catch { return null; }
      },
      log: this.log,
    });
    return this._source;
  }

  @rpcMethod({ permission: "system-only", risk: "read", everyday: true,
    description: "The weather forecast: each day's sky, high and low (°C) and chance of rain, with a line per day in text and a spoken answer in say (use it as it is). when: weekend, today, tomorrow, a weekday or YYYY-MM-DD (default: the next days). place: a town (default: the desktop's weather place).",
    intents: ["weather", "weather for the weekend", "what's the weather", "will it rain", "forecast", "temperature tomorrow", "is it going to rain", "how hot will it be"],
    example: { when: "weekend" },
    schema: z.object({ when: z.string().max(40).optional(), place: z.string().max(120).optional() }).optional()
  })
  async forecast(params = {}) {
    const config = await this.appServer.getService("OSConfigurationService").catch(() => null);
    const canvas = await config?.getSettings?.("desktop-canvas").catch(() => null);
    try {
      return await weatherForecast({ place: params?.place, when: params?.when, source: await this.weatherSource(), desktop: desktopPlace(canvas) });
    } catch (error) {
      this.log.warn("Weather forecast failed", { message: error.message });
      return { ok: false, code: error.code || "WEATHER_UNAVAILABLE", error: error.message };
    }
  }

  @rpcMethod({ permission: "system-only", risk: "read",
    description: "The weather now at a place, for the desktop's weather widgets: Open-Meteo-shaped current (temperature_2m, apparent_temperature, relative_humidity_2m, weather_code, wind_speed_10m, is_day) and today's daily high and low.",
    schema: z.object({ latitude: z.number().min(-90).max(90), longitude: z.number().min(-180).max(180) })
  })
  async current({ latitude, longitude }) {
    try {
      const data = await (await this.weatherSource()).forecast({ latitude, longitude, current: CURRENT_FIELDS, daily: TODAY_FIELDS, forecastDays: 1 });
      return { ok: true, source: data.source, current: data.current || null, daily: data.daily || null };
    } catch (error) {
      this.log.warn("Current weather failed", { message: error.message });
      return { ok: false, code: error.code || "WEATHER_UNAVAILABLE", error: error.message };
    }
  }

  @rpcMethod({ permission: "system-only", risk: "read",
    description: "Places to choose for the weather: those with a town's name, or the one city a time zone is named after. Each has name, region, country, latitude and longitude. An empty list means that none is known.",
    example: { name: "Lisbon" },
    schema: z.object({ name: z.string().trim().min(1).max(120).optional(), timeZone: z.string().min(1).max(128).optional(), language: z.string().max(16).optional() })
  })
  async findPlaces({ name, timeZone, language = "" } = {}) {
    try {
      const source = await this.weatherSource(), spoken = language.split(/[-_]/u)[0];
      const found = name ? await source.places(name, { language: spoken }) : [timeZone ? await source.placeOfZone(timeZone, { language: spoken }) : null].filter(Boolean);
      return { ok: true, places: found.map((place) => ({ name: place.name, region: place.admin1 || "", country: place.country || "", latitude: place.latitude, longitude: place.longitude })) };
    } catch (error) {
      this.log.warn("Looking up a place failed", { message: error.message });
      return { ok: false, code: error.code || "WEATHER_UNAVAILABLE", error: error.message };
    }
  }

  @rpcMethod({ permission: "system-only", risk: "read",
    description: "Where the weather comes from now: source (open-meteo or fixture), its fixture file, and whether an environment variable, the stored choice or the default chose it.",
    schema: z.object({}).optional()
  })
  async getSource() {
    return { ok: true, sources: WEATHER_SOURCES, ...(await (await this.weatherSource()).resolve()) };
  }

  @rpcMethod({ paths: { file: "read" }, permission: "system-only", risk: "local-write",
    description: "Choose where the weather comes from: open-meteo (the default; \"default\" also puts it back) or fixture, a fixed forecast from a JSON file (development images only; for showcase takes and tests).",
    schema: z.object({ source: z.enum([...WEATHER_SOURCES, "default"]), file: z.string().max(4096).optional() })
  })
  async setSource({ source, file }) {
    try {
      return { ok: true, ...(await (await this.weatherSource()).set({ source, file: file || null })) };
    } catch (error) {
      return { ok: false, code: error.code || "WEATHER_SOURCE_FAILED", error: error.message };
    }
  }
}
