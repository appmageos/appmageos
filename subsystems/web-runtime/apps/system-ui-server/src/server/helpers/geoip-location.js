// Where this computer roughly is, for the time zone guess only ("install can use
// ubuntu's location lookup"). The installer's time zone step and Settings › Date & Time offer the
// answer as "Suggested"; it never replaces a zone the person picked (OsTimezonePicker
// suggestTimezone).
//
// One request to the lookup Ubuntu's own installer uses (https://geoip.ubuntu.com/lookup, a small
// XML document: <Status>OK</Status>, <CountryCode>, <TimeZone>, plus the caller's address and a
// rough position, which are never read, kept or logged). First-Run spec §2:
//   - asked only while the one connectivity signal says `available`; otherwise the answer is null
//     at once and nothing is sent;
//   - one request with a 5 s deadline, no retry loop: after a failure, one more try on the next
//     change of the signal to `available`, then nothing more this boot;
//   - the answer is validated (a network sign-in page answers HTML) and kept for the boot (memory
//     plus a file in the runtime directory, which the next boot does not have);
//   - logs say only ok / the failure code.
import path from "node:path";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";

export const GEOIP_URL = "https://geoip.ubuntu.com/lookup";
export const GEOIP_DEADLINE_MS = 5000;
const MAX_BODY_BYTES = 16 * 1024;
const ZONE = /^[A-Za-z_]+(?:\/[A-Za-z0-9_+\-]+){0,2}$/u;
const COUNTRY = /^[A-Z]{2}$/u;

const tag = (xml, name) => {
  const match = String(xml).match(new RegExp(`<${name}>([^<]{0,80})</${name}>`, "u"));
  return match ? match[1].trim() : "";
};

/** { timezone, countryCode } from the lookup's XML, or null when it is not a usable answer. */
export function parseGeoipXml(text) {
  const xml = String(text ?? "");
  if (!/^\s*(?:<\?xml[^>]*\?>\s*)?<Response>/u.test(xml) || tag(xml, "Status") !== "OK") return null;
  const timezone = tag(xml, "TimeZone");
  const countryCode = tag(xml, "CountryCode").toUpperCase();
  if (!ZONE.test(timezone) || timezone === "Unknown") return null;
  return { timezone, countryCode: COUNTRY.test(countryCode) ? countryCode : "" };
}

/** The runtime-directory file that keeps the answer for the boot ($XDG_RUNTIME_DIR is a tmpfs). */
export function defaultCacheFile(env = process.env) {
  const dir = env.XDG_RUNTIME_DIR;
  // protected-place: in the runtime folder, gone at sign-out
  return dir ? path.join(dir, "appmage", "location-guess.json") : null;
}

export class GeoipLocation {
  /**
   * connectivity(): the signal's state ({ state }); onConnectivity(cb): subscribe, returns the
   * unsubscribe; fetchImpl: fetch; cacheFile: where the boot's answer is kept (null: memory only).
   */
  constructor({ connectivity, onConnectivity = () => () => {}, fetchImpl = globalThis.fetch, cacheFile = defaultCacheFile(), log = null, url = GEOIP_URL, deadlineMs = GEOIP_DEADLINE_MS } = {}) {
    this.connectivity = connectivity;
    this.onConnectivity = onConnectivity;
    this.fetchImpl = fetchImpl;
    this.cacheFile = cacheFile;
    this.log = log;
    this.url = url;
    this.deadlineMs = deadlineMs;
    this.answer = undefined; // undefined: not known yet; null: no answer this boot
    this.attempts = 0;
    this.inflight = null;
    this.unsubscribe = null;
    this.cacheRead = false;
  }

  /** The boot's answer, asking once when online; null when offline, failed or not known. */
  async lookup() {
    if (this.answer !== undefined) return this.answer;
    if (!this.cacheRead) {
      this.cacheRead = true;
      const cached = await this.readCache();
      if (cached) return (this.answer = cached);
    }
    if (this.inflight) return this.inflight;
    // A try is waiting for the network to come back: asking again does not send another request.
    if (this.unsubscribe) return null;
    const state = await this.currentState();
    if (state !== "available") {
      // Nothing is sent while offline or behind a sign-in page: one try once the network is back.
      this.armRetry();
      return null;
    }
    return this.attempt();
  }

  async currentState() {
    try { return (await this.connectivity?.())?.state || "unknown"; } catch { return "unknown"; }
  }

  /** One try on the next change of the signal to `available` (never more than one is armed). */
  armRetry() {
    if (this.unsubscribe || this.answer !== undefined || this.attempts >= 2) return;
    this.unsubscribe = this.onConnectivity((next) => {
      if (next?.state !== "available") return;
      this.disarm();
      this.attempt().catch(() => {});
    }) || null;
  }

  disarm() {
    try { this.unsubscribe?.(); } catch { /* already gone */ }
    this.unsubscribe = null;
  }

  attempt() {
    if (this.inflight) return this.inflight;
    this.attempts += 1;
    this.inflight = this.request()
      .then(async ({ result, code }) => {
        this.log?.info?.("geoip.lookup", { code });
        if (result) {
          this.answer = result;
          this.disarm();
          await this.writeCache(result);
        } else if (this.attempts >= 2) {
          this.answer = null; // no answer this boot; the person chooses
          this.disarm();
        } else {
          this.armRetry();
        }
        return result;
      })
      .finally(() => { this.inflight = null; });
    return this.inflight;
  }

  /** { result, code }: one GET with one deadline for the whole answer; the body is checked, never logged. */
  async request() {
    if (typeof this.fetchImpl !== "function") return { result: null, code: "no-fetch" };
    const controller = new AbortController();
    let timer = null;
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => {
        const error = Object.assign(new Error("deadline"), { name: "TimeoutError" });
        controller.abort(error);
        reject(error);
      }, this.deadlineMs);
    });
    deadline.catch(() => {});
    try {
      const response = await Promise.race([
        this.fetchImpl(this.url, { redirect: "error", signal: controller.signal, headers: { accept: "text/xml, application/xml" } }),
        deadline,
      ]);
      if (!response?.ok) return { result: null, code: `http-${response?.status || 0}` };
      const text = await Promise.race([response.text(), deadline]);
      if (typeof text !== "string" || text.length > MAX_BODY_BYTES) return { result: null, code: "invalid" };
      const result = parseGeoipXml(text);
      return result ? { result, code: "ok" } : { result: null, code: "invalid" };
    } catch (error) {
      return { result: null, code: error?.name === "TimeoutError" || error?.name === "AbortError" ? "timeout" : "network" };
    } finally {
      clearTimeout(timer);
    }
  }

  async readCache() {
    if (!this.cacheFile) return null;
    try {
      const data = JSON.parse(await readFile(this.cacheFile, "utf8"));
      return ZONE.test(data?.timezone || "") ? { timezone: data.timezone, countryCode: COUNTRY.test(data.countryCode || "") ? data.countryCode : "" } : null;
    } catch { return null; }
  }

  async writeCache(result) {
    if (!this.cacheFile) return;
    try {
      await mkdir(path.dirname(this.cacheFile), { recursive: true, mode: 0o700 });
      const tmp = `${this.cacheFile}.tmp`;
      await writeFile(tmp, JSON.stringify({ timezone: result.timezone, countryCode: result.countryCode }), { mode: 0o600 });
      await rename(tmp, this.cacheFile);
    } catch (error) {
      this.log?.debug?.("geoip.cache.unwritable", { code: error?.code });
    }
  }

  destroy() { this.disarm(); }
}
