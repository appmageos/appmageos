import { Logger } from "@appmage/app-sdk/server";
import { RadioBrowserProvider } from "./providers/RadioBrowserProvider.js";

export const DEFAULT_PREPOPULATED_STATIONS = [
  {
    stationuuid: "dance-wave-online",
    name: "Dance Wave!",
    url: "https://dancewave.online/dance.mp3",
    favicon: "https://dancewave.online/favicon.ico",
    country: "Hungary",
    countrycode: "HU",
    language: "English",
    tags: "dance,club,electronic,house,edm",
    codec: "MP3",
    bitrate: 128,
    votes: 4520
  },
  {
    stationuuid: "mangoradio-germany",
    name: "MANGORADIO",
    url: "https://mangoradio.stream.laut.fm/mangoradio",
    favicon: "https://laut.fm/favicon.ico",
    country: "Germany",
    countrycode: "DE",
    language: "German",
    tags: "pop,top40,hits,dance",
    codec: "MP3",
    bitrate: 192,
    votes: 3890
  },
  {
    stationuuid: "radio-paradise-main",
    name: "Radio Paradise",
    url: "https://stream-uk1.radioparadise.com/aac-320",
    favicon: "https://radioparadise.com/favicon.ico",
    country: "United States",
    countrycode: "US",
    language: "English",
    tags: "eclectic,rock,indie,alternative",
    codec: "AAC",
    bitrate: 320,
    votes: 6200
  },
  {
    stationuuid: "reyfm-original",
    name: "REYFM - #original",
    url: "https://listen.reyfm.de/original_192kbps.mp3",
    favicon: "https://reyfm.de/favicon.ico",
    country: "Germany",
    countrycode: "DE",
    language: "German",
    tags: "electronic,dance,charts",
    codec: "MP3",
    bitrate: 192,
    votes: 3100
  },
  {
    stationuuid: "somafm-groove-salad",
    name: "SomaFM: Groove Salad",
    url: "https://ice6.somafm.com/groovesalad-128-mp3",
    favicon: "https://somafm.com/favicon.ico",
    country: "United States",
    countrycode: "US",
    language: "English",
    tags: "ambient,downtempo,chill,chillout",
    codec: "MP3",
    bitrate: 128,
    votes: 5400
  },
  {
    stationuuid: "classic-vinyl-hd",
    name: "Classic Vinyl HD",
    url: "https://icecast.walmradio.com:8443/classic",
    favicon: "https://walmradio.com/favicon.ico",
    country: "United States",
    countrycode: "US",
    language: "English",
    tags: "classic rock,70s,80s,vinyl",
    codec: "MP3",
    bitrate: 128,
    votes: 2800
  },
  {
    stationuuid: "kexp-903-fm",
    name: "KEXP 90.3 FM",
    url: "https://kexp.streamguys1.com/kexp128.mp3",
    favicon: "https://kexp.org/favicon.ico",
    country: "United States",
    countrycode: "US",
    language: "English",
    tags: "indie,alternative,variety",
    codec: "MP3",
    bitrate: 128,
    votes: 4900
  },
  {
    stationuuid: "somafm-def-con",
    name: "SomaFM: DEF CON Radio",
    url: "https://ice6.somafm.com/defcon-128-mp3",
    favicon: "https://somafm.com/favicon.ico",
    country: "United States",
    countrycode: "US",
    language: "English",
    tags: "electronic,synth,hacker,cyberpunk",
    codec: "MP3",
    bitrate: 128,
    votes: 4100
  },
  {
    stationuuid: "linn-jazz-uk",
    name: "Linn Jazz",
    url: "http://radio.linn.co.uk:8000/stream",
    favicon: "https://linn.co.uk/favicon.ico",
    country: "United Kingdom",
    countrycode: "GB",
    language: "English",
    tags: "jazz,vocal,audiophile",
    codec: "MP3",
    bitrate: 320,
    votes: 3700
  },
  {
    stationuuid: "somafm-secret-agent",
    name: "SomaFM: Secret Agent",
    url: "https://ice6.somafm.com/secretagent-128-mp3",
    favicon: "https://somafm.com/favicon.ico",
    country: "United States",
    countrycode: "US",
    language: "English",
    tags: "lounge,spy,soundtracks,cinematic",
    codec: "MP3",
    bitrate: 128,
    votes: 3300
  }
];

export class RadioDirectoryService {
  constructor(appServer, db) {
    this.appServer = appServer;
    this.db = db;
    this.provider = new RadioBrowserProvider(appServer?.log || Logger.getLogger("RadioDirectoryService"));
  }

  async _getCachedOrFetch(cacheKey, ttlMs, fetchFn) {
    const now = Date.now();
    try {
      const row = await this.db.get("SELECT data_json, expires_at FROM radio_cache WHERE cache_key = ?", [cacheKey]);
      if (row && row.expires_at > now) {
        return JSON.parse(row.data_json);
      }
    } catch {}

    try {
      const data = await fetchFn();
      if (data && Array.isArray(data) && data.length > 0) {
        await this.db.run(`
          INSERT INTO radio_cache (cache_key, data_json, expires_at)
          VALUES (?, ?, ?)
          ON CONFLICT(cache_key) DO UPDATE SET data_json = excluded.data_json, expires_at = excluded.expires_at
        `, [cacheKey, JSON.stringify(data), now + ttlMs]);
        return data;
      }
    } catch (err) {
      // If network fetch fails, attempt to return stale cached copy if available
      try {
        const staleRow = await this.db.get("SELECT data_json FROM radio_cache WHERE cache_key = ?", [cacheKey]);
        if (staleRow) return JSON.parse(staleRow.data_json);
      } catch {}
    }

    // Default fallback
    return null;
  }

  /** The stations with the person's own hearts, wherever the list comes from. */
  async _withHearts(stations) {
    const mine = new Set((await this.getFavorites()).map((station) => station.stationuuid));
    return stations.map((station) => ({ ...station, isFavorite: mine.has(station.stationuuid) }));
  }

  async getRadioHome(userLocale = "en") {
    // 1. Get Favorites
    const favorites = await this.getFavorites();

    // 2. Derive region country code from locale (e.g. "en-US" -> "US", "ta-IN" -> "IN")
    let countryCode = "US";
    try { countryCode = new Intl.Locale(userLocale || "en").maximize().region || countryCode; } catch { /* not a locale */ }

    // 3. Fetch popular, trending, and local
    const [popularData, trendingData, localData] = await Promise.all([
      this._getCachedOrFetch("home:popular", 3600 * 1000, () => this.provider.getPopularStations({ limit: 20 })),
      this._getCachedOrFetch("home:trending", 3600 * 1000, () => this.provider.getTrendingStations({ limit: 20 })),
      this._getCachedOrFetch(`home:country:${countryCode}`, 3600 * 1000, () => this.provider.getByCountry({ countryCode, limit: 12 }))
    ]);

    const popular = (popularData && popularData.length > 0) ? popularData : DEFAULT_PREPOPULATED_STATIONS.slice(0, 8);
    const trending = (trendingData && trendingData.length > 0) ? trendingData : DEFAULT_PREPOPULATED_STATIONS.slice(2, 10);
    const local = (localData && localData.length > 0) ? localData : DEFAULT_PREPOPULATED_STATIONS.filter((station) => station.countrycode === countryCode);

    return {
      popular: await this._withHearts(popular),
      trending: await this._withHearts(trending),
      local: await this._withHearts(local),
      favorites,
      countryCode
    };
  }

  async searchStations(params) {
    const cacheKey = `search:${JSON.stringify(params)}`;
    const results = await this._getCachedOrFetch(cacheKey, 600 * 1000, () => this.provider.search(params));
    if (results && results.length > 0) return this._withHearts(results);

    // Offline: the built-in stations that fit every word that was asked for, never others in their place.
    const has = (value, asked) => !asked || String(value).toLowerCase().includes(String(asked).toLowerCase());
    return this._withHearts(DEFAULT_PREPOPULATED_STATIONS.filter((station) => (has(station.name, params.name) || has(station.tags, params.name) || has(station.country, params.name))
      && has(station.tags, params.tag) && has(station.country, params.country) && has(station.countrycode, params.countrycode) && has(station.language, params.language)));
  }

  async getStationsByCountry(countryCode, limit = 40) {
    const cacheKey = `country:${countryCode.toLowerCase()}:${limit}`;
    const results = await this._getCachedOrFetch(cacheKey, 3600 * 1000, () => this.provider.getByCountry({ countryCode, limit }));
    return this._withHearts((results && results.length > 0) ? results : DEFAULT_PREPOPULATED_STATIONS.filter(s => s.countrycode === countryCode.toUpperCase()));
  }

  async getStationsByLanguage(language, limit = 40) {
    const cacheKey = `language:${language.toLowerCase()}:${limit}`;
    const results = await this._getCachedOrFetch(cacheKey, 3600 * 1000, () => this.provider.getByLanguage({ language, limit }));
    return this._withHearts((results && results.length > 0) ? results : DEFAULT_PREPOPULATED_STATIONS.filter(s => s.language.toLowerCase() === language.toLowerCase()));
  }

  async getStationsByTag(tag, limit = 40) {
    const cacheKey = `tag:${tag.toLowerCase()}:${limit}`;
    const results = await this._getCachedOrFetch(cacheKey, 3600 * 1000, () => this.provider.getByTag({ tag, limit }));
    if (results && results.length > 0) return this._withHearts(results);
    const t = tag.toLowerCase();
    return this._withHearts(DEFAULT_PREPOPULATED_STATIONS.filter(s => s.tags.toLowerCase().includes(t)));
  }

  async getCategories() {
    const [countries, languages, tags] = await Promise.all([
      this._getCachedOrFetch("catalog:countries", 86400 * 1000, () => this.provider.getCountries({ limit: 80 })),
      this._getCachedOrFetch("catalog:languages", 86400 * 1000, () => this.provider.getLanguages({ limit: 50 })),
      this._getCachedOrFetch("catalog:tags", 86400 * 1000, () => this.provider.getTags({ limit: 50 }))
    ]);

    return {
      countries: countries || [
        { name: "United States", iso_3166_1: "US", stationcount: 4500 },
        { name: "Germany", iso_3166_1: "DE", stationcount: 3200 },
        { name: "United Kingdom", iso_3166_1: "GB", stationcount: 2800 },
        { name: "France", iso_3166_1: "FR", stationcount: 2100 },
        { name: "Canada", iso_3166_1: "CA", stationcount: 1400 },
        { name: "India", iso_3166_1: "IN", stationcount: 1100 }
      ],
      languages: languages || [
        { name: "English", iso_639: "en", stationcount: 8500 },
        { name: "German", iso_639: "de", stationcount: 3100 },
        { name: "Spanish", iso_639: "es", stationcount: 2400 },
        { name: "French", iso_639: "fr", stationcount: 1900 },
        { name: "Tamil", iso_639: "ta", stationcount: 250 }
      ],
      tags: tags || [
        { name: "pop", stationcount: 6200 },
        { name: "rock", stationcount: 5100 },
        { name: "electronic", stationcount: 4300 },
        { name: "dance", stationcount: 3900 },
        { name: "news", stationcount: 3400 },
        { name: "jazz", stationcount: 2900 },
        { name: "classical", stationcount: 2500 },
        { name: "ambient", stationcount: 1800 }
      ]
    };
  }

  async getFavorites() {
    const rows = await this.db.all("SELECT * FROM radio_favorites ORDER BY created_at DESC") || [];
    return rows.map(r => ({
      stationuuid: r.station_uuid,
      name: r.name,
      url: r.resolved_url || r.url,
      rawUrl: r.url,
      favicon: r.favicon || "",
      country: r.country || "",
      countrycode: r.country_code || "",
      language: r.language || "",
      tags: r.tags || "",
      codec: r.codec || "MP3",
      bitrate: r.bitrate || 128,
      votes: r.votes || 0,
      isFavorite: true,
      isManual: Boolean(r.station_uuid.startsWith("manual_"))
    }));
  }

  async isFavorite(stationuuid) {
    const row = await this.db.get("SELECT 1 FROM radio_favorites WHERE station_uuid = ?", [stationuuid]);
    return Boolean(row);
  }

  async addFavorite(station) {
    if (!station?.stationuuid || !(station.rawUrl || station.url)) throw Object.assign(new Error("A station needs its id and its address"), { code: "INVALID_STATION" });
    const now = new Date().toISOString();
    await this.db.run(`
      INSERT INTO radio_favorites (
        station_uuid, name, url, resolved_url, favicon, country, country_code, language, tags, codec, bitrate, votes, created_at, last_resolved_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(station_uuid) DO UPDATE SET
        name = excluded.name,
        url = excluded.url,
        resolved_url = excluded.resolved_url,
        favicon = excluded.favicon,
        country = excluded.country,
        country_code = excluded.country_code,
        language = excluded.language,
        tags = excluded.tags,
        codec = excluded.codec,
        bitrate = excluded.bitrate,
        last_resolved_at = excluded.last_resolved_at
    `, [
      station.stationuuid,
      station.name || "Untitled Station",
      station.rawUrl || station.url,
      station.url,
      station.favicon || "",
      station.country || "",
      station.countrycode || "",
      station.language || "",
      station.tags || "",
      station.codec || "MP3",
      station.bitrate || 128,
      station.votes || 0,
      now,
      now
    ]);
    return true;
  }

  async removeFavorite(stationuuid) {
    if (!stationuuid) return false;
    await this.db.run("DELETE FROM radio_favorites WHERE station_uuid = ?", [stationuuid]);
    return true;
  }

  async addManualStation({ name, url, genre, country }) {
    name = String(name || "").trim();
    url = String(url || "").trim();
    if (!name) throw Object.assign(new Error("A station needs a name"), { code: "INVALID_STATION" });
    if (!/^https?:$/u.test(URL.parse(url)?.protocol)) throw Object.assign(new Error("A station's address begins with http:// or https://"), { code: "INVALID_STATION" });
    const stationuuid = `manual_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const now = new Date().toISOString();

    await this.db.run(`
      INSERT INTO radio_favorites (
        station_uuid, name, url, resolved_url, favicon, country, country_code, language, tags, codec, bitrate, votes, created_at, last_resolved_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `, [
      stationuuid,
      name,
      url,
      url,
      "",
      country || "Custom",
      "",
      "",
      genre || "Custom",
      "STREAM",
      0,
      0,
      now,
      now
    ]);

    return {
      stationuuid,
      name,
      url,
      tags: genre || "Custom",
      country: country || "Custom",
      isFavorite: true,
      isManual: true
    };
  }
}
