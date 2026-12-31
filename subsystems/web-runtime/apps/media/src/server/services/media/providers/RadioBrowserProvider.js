import { Logger } from "@appmage/app-sdk/server";
// availability-single-source: finds the radio directory's mirror servers (DNS round robin), not an online check
import dns from "node:dns/promises";

const DEFAULT_MIRRORS = [
  "https://de1.api.radio-browser.info",
  "https://nl1.api.radio-browser.info",
  "https://at1.api.radio-browser.info"
];

const USER_AGENT = "AppMageOS-Media/0.2 (https://appmage.online; multimedia-native)";

export class RadioBrowserProvider {
  constructor(logger = Logger.getLogger("RadioBrowserProvider")) {
    this.log = logger;
    this.activeMirror = null;
    this.mirrorLastResolved = 0;
    this.mirrorTtl = 3600 * 1000; // 1 hour
  }

  async resolveActiveMirror() {
    const now = Date.now();
    if (this.activeMirror && (now - this.mirrorLastResolved < this.mirrorTtl)) {
      return this.activeMirror;
    }

    try {
      // Discover live mirror servers via DNS lookup of all.api.radio-browser.info
      const ips = await dns.resolve4("all.api.radio-browser.info").catch(() => []);
      if (ips.length > 0) {
        // Reverse-lookup hostnames or test servers
        const candidates = [];
        for (const ip of ips) {
          try {
            const hostnames = await dns.reverse(ip).catch(() => []);
            if (hostnames.length > 0) {
              candidates.push(`https://${hostnames[0]}`);
            }
          } catch {}
        }
        if (candidates.length > 0) {
          // Pick a random healthy candidate
          const shuffled = candidates.sort(() => Math.random() - 0.5);
          for (const cand of shuffled) {
            if (await this._testMirror(cand)) {
              this.activeMirror = cand;
              this.mirrorLastResolved = now;
              return this.activeMirror;
            }
          }
        }
      }
    } catch (err) {
      this.log.warn?.(`[RadioBrowserProvider] Mirror DNS discovery failed: ${err.message}`);
    }

    // Fallback to pre-configured standard mirrors
    const fallbackShuffled = [...DEFAULT_MIRRORS].sort(() => Math.random() - 0.5);
    for (const mirror of fallbackShuffled) {
      if (await this._testMirror(mirror)) {
        this.activeMirror = mirror;
        this.mirrorLastResolved = now;
        return this.activeMirror;
      }
    }

    this.activeMirror = DEFAULT_MIRRORS[0];
    this.mirrorLastResolved = now;
    return this.activeMirror;
  }

  async _testMirror(mirrorUrl) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 2500);
      const res = await fetch(`${mirrorUrl}/json/stats`, {
        headers: { "User-Agent": USER_AGENT },
        signal: controller.signal
      });
      clearTimeout(timer);
      return res.ok;
    } catch {
      return false;
    }
  }

  async _request(endpoint, params = {}) {
    const mirror = await this.resolveActiveMirror();
    const url = new URL(`${mirror}/json/${endpoint}`);
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null && v !== "") {
        url.searchParams.set(k, String(v));
      }
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 7000);

    try {
      const res = await fetch(url.toString(), {
        headers: {
          "User-Agent": USER_AGENT,
          "Accept": "application/json"
        },
        signal: controller.signal
      });
      clearTimeout(timer);

      if (!res.ok) {
        throw new Error(`Radio Browser HTTP ${res.status}: ${res.statusText}`);
      }

      const data = await res.json();
      if (!Array.isArray(data)) return data;
      if (endpoint.startsWith("tags")) {
        return data.map(t => ({
          name: t.name || "",
          stationcount: typeof t.stationcount === "number" ? t.stationcount : (parseInt(t.stationcount, 10) || 0)
        }));
      }
      if (endpoint.startsWith("countries")) {
        return data.map(c => ({
          name: c.name || "",
          iso_3166_1: c.iso_3166_1 || c.countrycode || "",
          stationcount: typeof c.stationcount === "number" ? c.stationcount : (parseInt(c.stationcount, 10) || 0)
        }));
      }
      if (endpoint.startsWith("languages")) {
        return data.map(l => ({
          name: l.name || "",
          iso_639: l.iso_639 || l.code || "",
          stationcount: typeof l.stationcount === "number" ? l.stationcount : (parseInt(l.stationcount, 10) || 0)
        }));
      }
      return data.map(st => this._sanitizeStation(st));
    } catch (err) {
      clearTimeout(timer);
      // Invalidate mirror cache on failure
      this.activeMirror = null;
      throw err;
    }
  }

  _isSsrfTarget(urlStr) {
    try {
      const parsed = new URL(urlStr);
      const host = parsed.hostname.toLowerCase();
      if (host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "0.0.0.0") return true;
      if (host.startsWith("10.") || host.startsWith("192.168.") || host.startsWith("169.254.")) return true;
      if (host.startsWith("172.")) {
        const parts = host.split(".");
        const second = parseInt(parts[1], 10);
        if (second >= 16 && second <= 31) return true;
      }
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return true;
      return false;
    } catch {
      return true;
    }
  }

  _sanitizeStation(st) {
    if (!st || typeof st !== "object") return st;
    const streamUrl = st.url_resolved || st.url || "";
    const isSafe = !this._isSsrfTarget(streamUrl);

    return {
      stationuuid: st.stationuuid,
      name: st.name?.trim() || "Untitled Station",
      url: isSafe ? streamUrl : "",
      rawUrl: isSafe ? st.url : "",
      homepage: st.homepage || "",
      favicon: st.favicon || "",
      tags: st.tags || "",
      country: st.country || "",
      countrycode: st.countrycode || "",
      state: st.state || "",
      language: st.language || "",
      votes: st.votes || 0,
      codec: st.codec || "MP3",
      bitrate: st.bitrate || 128,
      hls: Boolean(st.hls),
      lastcheckok: Boolean(st.lastcheckok),
      clickcount: st.clickcount || 0
    };
  }

  async getPopularStations({ limit = 40 } = {}) {
    return this._request("stations/topclick", {
      limit,
      hidebroken: "true"
    });
  }

  async getTrendingStations({ limit = 40 } = {}) {
    return this._request("stations/topvote", {
      limit,
      hidebroken: "true"
    });
  }

  async getByCountry({ countryCode, limit = 40 } = {}) {
    return this._request(`stations/bycountrycodeexact/${encodeURIComponent(countryCode.toLowerCase())}`, {
      limit,
      hidebroken: "true",
      order: "votes",
      reverse: "true"
    });
  }

  async getByLanguage({ language, limit = 40 } = {}) {
    return this._request(`stations/bylanguageexact/${encodeURIComponent(language.toLowerCase())}`, {
      limit,
      hidebroken: "true",
      order: "votes",
      reverse: "true"
    });
  }

  async getByTag({ tag, limit = 40 } = {}) {
    return this._request(`stations/bytagexact/${encodeURIComponent(tag.toLowerCase())}`, {
      limit,
      hidebroken: "true",
      order: "votes",
      reverse: "true"
    });
  }

  async search({ name, tag, country, countrycode, language, limit = 50 } = {}) {
    return this._request("stations/search", {
      name,
      tag,
      country,
      countrycode,
      language,
      limit,
      hidebroken: "true",
      order: "votes",
      reverse: "true"
    });
  }

  async getCountries({ limit = 100 } = {}) {
    return this._request("countries", { limit, order: "stationcount", reverse: "true" });
  }

  async getLanguages({ limit = 60 } = {}) {
    return this._request("languages", { limit, order: "stationcount", reverse: "true" });
  }

  async getTags({ limit = 60 } = {}) {
    return this._request("tags", { limit, order: "stationcount", reverse: "true" });
  }

  async resolveStation(stationuuid) {
    const list = await this._request(`stations/byuuid/${encodeURIComponent(stationuuid)}`);
    return list[0] || null;
  }

  async clickStation(stationuuid) {
    try {
      const mirror = await this.resolveActiveMirror();
      await fetch(`${mirror}/json/url/${encodeURIComponent(stationuuid)}`, {
        headers: { "User-Agent": USER_AGENT },
        signal: AbortSignal.timeout(7000)
      }).catch(() => {});
    } catch {}
  }
}
