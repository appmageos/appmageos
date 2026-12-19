// Live data for installed widgets and applets that declare "channels" in extension.json
// (UserExtensions DATA_CHANNELS). The extension's frame is sandboxed with no network, so the
// desktop reads the data and posts it in; the frame's receiver hands it to appmage.on(channel).
// The weather is read through WeatherRpc.current, the OS's one weather source (weather-source.js on
// the server): this file never names a weather service.

const WEATHER_TTL_MS = 10 * 60 * 1000;

// WMO weather interpretation codes (Open-Meteo), in plain words.
const CONDITIONS = [
  [[0], "Clear"], [[1], "Mainly clear"], [[2], "Partly cloudy"], [[3], "Overcast"], [[45, 48], "Fog"],
  [[51, 53, 55, 56, 57], "Drizzle"], [[61, 63, 65, 66, 67], "Rain"], [[71, 73, 75, 77], "Snow"],
  [[80, 81, 82], "Rain showers"], [[85, 86], "Snow showers"], [[95, 96, 99], "Thunderstorm"],
];

export function weatherCondition(code) {
  return CONDITIONS.find(([codes]) => codes.includes(Number(code)))?.[1] || "Unknown";
}

/** The weather channel's value from WeatherRpc.current's (Open-Meteo-shaped) answer; null when it is incomplete. */
export function weatherFromOpenMeteo(data, location, now = Date.now()) {
  const current = data?.current;
  const daily = data?.daily;
  if (!current || !Number.isFinite(current.temperature_2m)) return null;
  const round = (value) => (Number.isFinite(value) ? Math.round(value) : null);
  return {
    location: String(location || ""),
    temperature: round(current.temperature_2m),
    apparent: round(current.apparent_temperature),
    high: round(daily?.temperature_2m_max?.[0]),
    low: round(daily?.temperature_2m_min?.[0]),
    humidity: round(current.relative_humidity_2m),
    wind: round(current.wind_speed_10m),
    code: Number.isFinite(current.weather_code) ? current.weather_code : null,
    condition: weatherCondition(current.weather_code),
    isDay: current.is_day === undefined ? null : Boolean(current.is_day),
    updatedAt: new Date(now).toISOString(),
  };
}

/** Sends one channel's value to an extension frame (its receiver checks the sender is the parent). */
export function sendExtensionData(frame, channel, data) {
  frame?.contentWindow?.postMessage({ appmage: "data", channel, data }, "*");
}

export class ExtensionDataFeeds {
  get log() { return this._log || (this._log = new window.Logger(this.constructor.name)); }

  /** read({latitude, longitude}): WeatherRpc.current's answer; place(): { latitude, longitude, location } of the desktop's weather. */
  constructor({ read, place, now = () => Date.now() } = {}) {
    this.read = read;
    this.place = place;
    this.now = now;
    this.frames = new Map(); // key -> { frame, channels }
    this.cache = new Map(); // channel -> { key, at, value }
  }

  /** A frame that has loaded; it gets the current value of each declared channel. */
  attach(key, frame, channels = []) {
    const wanted = (channels || []).filter((channel) => channel === "weather");
    if (!wanted.length) { this.frames.delete(key); return; }
    this.frames.set(key, { frame, channels: wanted });
    // Kept current while someone is showing it; stops by itself once no frame is left.
    this.timer ||= setInterval(() => {
      if (!this.frames.size) { clearInterval(this.timer); this.timer = null; return; }
      this.refresh().catch((error) => this.log.warn("Extension data refresh failed", { error: error?.message }));
    }, WEATHER_TTL_MS);
    this.refresh().catch((error) => this.log.warn("Extension data refresh failed", { error: error?.message }));
  }

  detach(key) { this.frames.delete(key); }

  /** Reads each channel someone wants (cached) and sends it to every frame that declared it. */
  async refresh({ force = false } = {}) {
    for (const [key, entry] of this.frames) if (!entry.frame?.isConnected) this.frames.delete(key);
    const wanted = new Set([...this.frames.values()].flatMap((entry) => entry.channels));
    if (!wanted.has("weather")) return;
    const value = await this.weather({ force });
    if (!value) return;
    for (const { frame, channels } of this.frames.values()) if (channels.includes("weather")) sendExtensionData(frame, "weather", value);
  }

  /** One read at a time: frames mounting together share it. */
  weather(options = {}) {
    return (this._pending ||= this.readWeather(options).finally(() => { this._pending = null; }));
  }

  async readWeather({ force = false } = {}) {
    const place = this.place?.() || null;
    if (!place) return null;
    const key = `${place.latitude},${place.longitude}`;
    const cached = this.cache.get("weather");
    if (!force && cached?.key === key && this.now() - cached.at < WEATHER_TTL_MS) return cached.value;
    try {
      const answer = await this.read({ latitude: Number(place.latitude), longitude: Number(place.longitude) });
      if (!answer?.ok) throw new Error(answer?.error || "Weather unavailable");
      const value = weatherFromOpenMeteo(answer, place.location, this.now());
      if (value) this.cache.set("weather", { key, at: this.now(), value });
      return value || cached?.value || null;
    } catch (error) {
      this.log.warn("Weather for widgets could not be read", { error: error?.message });
      return cached?.value || null;
    }
  }
}
