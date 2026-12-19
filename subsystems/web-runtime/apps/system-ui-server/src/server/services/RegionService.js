// Where this computer roughly is and which regional formats it has, for the
// installer's Before you start strip and Settings › Language & Region / Date & Time:
//   - guessLocation(): { timezone, countryCode } from Ubuntu's location lookup, only while the one
//     connectivity signal is `available` (helpers/geoip-location.js; First-Run spec §2, §5), or null;
//   - formatLocales(): the UTF-8 locales this system generated (`locale -a`), which the formats
//     choice is made from (OsRegionFormats.js).
import { BaseService } from "../../../../user-session-server/src/runtime-kit/index.js";
import { execFile } from "node:child_process";
import { GeoipLocation } from "../helpers/geoip-location.js";

const LOCALE_NAME = /^[a-z]{2,3}_[A-Z]{2}(?:\.(?:utf8|UTF-8))?(?:@[a-z]+)?$/u;

/**
 * The `locale -a` lines that name a country's locale, as "<ll>_<CC>.UTF-8[@modifier]", one per
 * locale ("en_IN" and "en_IN.utf8" are one). The image generates only UTF-8 locales
 * (scripts/image-size-guard.py locale-gen), and glibc finds "en_IN.UTF-8" for either spelling.
 */
export function formatLocaleNames(stdout) {
  const out = new Set();
  for (const line of String(stdout || "").split("\n")) {
    const name = line.trim();
    if (!LOCALE_NAME.test(name)) continue;
    const [, base, modifier = ""] = name.match(/^([a-z]{2,3}_[A-Z]{2})(?:\.[A-Za-z0-9-]+)?(@[a-z]+)?$/u);
    out.add(`${base}.UTF-8${modifier}`);
  }
  return [...out].sort();
}

export default class RegionService extends BaseService {
  async initialize() {
    this.geo = new GeoipLocation({
      connectivity: async () => (await this.platform())?.getConnectivity?.() || null,
      onConnectivity: (listener) => {
        let off = () => {};
        let gone = false;
        this.platform().then((platform) => { if (!gone && platform?.onConnectivity) off = platform.onConnectivity(listener); }).catch(() => {});
        return () => { gone = true; off(); };
      },
      log: this.log,
    });
    this._locales = null;
  }

  async platform() {
    try { return await this.appServer?.getService?.("PlatformCapabilityService"); } catch { return null; }
  }

  /** { timezone, countryCode } or null (offline, not known, or the lookup failed this boot). */
  async guessLocation() {
    return this.geo.lookup();
  }

  /** The UTF-8 format locales this system has ("en_IN.UTF-8", ...); read once, 5 s deadline. */
  async formatLocales() {
    if (!this._locales) {
      this._locales = new Promise((resolve) => {
        execFile("locale", ["-a"], { timeout: 5000 }, (error, stdout) => resolve(error ? null : formatLocaleNames(stdout)));
      }).then((list) => { if (!list) this._locales = null; return list || []; });
    }
    return this._locales;
  }

  async destroy() { this.geo?.destroy(); }
}
