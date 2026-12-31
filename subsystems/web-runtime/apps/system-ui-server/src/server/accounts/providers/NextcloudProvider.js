import { accountServerUrl } from "../accountPrivacy.js";
import { BaseAccountProvider } from "../BaseAccountProvider.js";
import { isExplicitRejection } from "../accountFailure.js";
import { CalDavCalendars } from "../calendars/CalDavCalendars.js";
import { provideCalendars } from "../calendars/provideCalendars.js";
import { CardDavContacts, provideContacts } from "../contacts/CardDavContacts.js";

const davOf = (serverUrl) => [`${serverUrl.replace(/\/+$/u, "")}/remote.php/dav/`];

export default class NextcloudProvider extends BaseAccountProvider {
  static id = "nextcloud";
  static name = "Nextcloud / ownCloud";
  static icon = "bi bi-clouds-fill";
  static category = "email_productivity";
  static supportedServices = ["mail", "calendar", "contacts", "chat", "files"];
  static authMode = "credentials";
  static authType = "credentials";
  static capabilities = ["mail", "calendar", "contacts", "chat", "files"];

  calendars = provideCalendars(this, new CalDavCalendars({ log: this.log, places: davOf }));
  contacts = provideContacts(this, new CardDavContacts({ log: this.log, places: davOf }));

  getAuthSpec() {
    return {
      type: "form_fields",
      fields: [
        { name: "serverUrl", label: "Nextcloud Server URL", type: "url", placeholder: "https://cloud.example.com", required: true },
        { name: "username", label: "Username", type: "text", required: true },
        { name: "password", label: "App Password / Token", type: "password", required: true }
      ]
    };
  }

  async validateCredentials(payload) {
    if (!payload?.serverUrl || !payload?.username || !payload?.password) {
      throw new Error("Missing Nextcloud server URL or credentials");
    }
    return true;
  }

  async verifyConnection(account, credentials) {
    const creds = credentials || {};
    const serverUrl = (creds.serverUrl || account.config?.serverUrl || "").replace(/\/+$/, "");
    const username = creds.username || account.username;
    const password = creds.password;

    if (!serverUrl || !username || !password) {
      return {
        healthy: false,
        status: "action_required",
        message: "Missing Nextcloud server URL or credentials",
        services: this._buildServiceStatus(account, false, "action_required"),
        latencyMs: 0
      };
    }

    const startTime = Date.now();
    try {
      const probeUrl = `${serverUrl}/ocs/v2.php/core/getcapabilities?format=json`;
      const authHeader = "Basic " + Buffer.from(`${username}:${password}`).toString("base64");
      const res = await this._httpGet(probeUrl, authHeader);
      const latencyMs = Date.now() - startTime;

      const ocs = res?.ocs?.data?.capabilities;
      const serviceHealth = {};
      for (const service of this.supportedServices) {
        const isEnabled = account?.services?.[service]?.enabled ?? true;
        if (!isEnabled) {
          serviceHealth[service] = { healthy: true, status: "disabled" };
        } else {
          serviceHealth[service] = {
            healthy: true,
            status: "connected",
            lastChecked: new Date().toISOString()
          };
        }
      }

      return {
        healthy: true,
        status: "connected",
        user: username,
        serverVersion: res?.ocs?.data?.version?.string || "Nextcloud",
        services: serviceHealth,
        latencyMs
      };
    } catch (err) {
        // No answer at all is not an account failure (First-Run spec §2 rule 6): only
        // the provider rejecting the credentials marks the account; the caller keeps it as is.
        if (!isExplicitRejection(err)) throw err;
      return {
        healthy: false,
        status: "action_required",
        message: `Nextcloud probe failed: ${err.message}`,
        services: this._buildServiceStatus(account, false, "action_required"),
        latencyMs: Date.now() - startTime
      };
    }
  }

  _buildServiceStatus(account, healthy, status) {
    const s = {};
    for (const service of this.supportedServices) {
      s[service] = { healthy, status };
    }
    return s;
  }

  async _httpGet(urlStr, authHeader) {
    const parsed = accountServerUrl(urlStr);
    const mod = parsed.protocol === "https:" ? await import("https") : await import("http");
    return new Promise((resolve, reject) => {
      const req = mod.default.request(parsed, {
        method: "GET",
        headers: {
          "Authorization": authHeader,
          "OCS-APIRequest": "true",
          "Accept": "application/json",
          "User-Agent": "AppMageOS-AccountService/1.0"
        },
        timeout: 8000
      }, (res) => {
        let data = "";
        res.on("data", chunk => data += chunk);
        res.on("end", () => {
          try {
            const json = JSON.parse(data);
            if (res.statusCode >= 200 && res.statusCode < 300) resolve(json);
            else reject(Object.assign(new Error(json?.ocs?.meta?.message || `HTTP ${res.statusCode}`), { status: res.statusCode }));
          } catch (e) {
            if (res.statusCode >= 200 && res.statusCode < 300) resolve({});
            else reject(Object.assign(new Error(`HTTP ${res.statusCode}`), { status: res.statusCode }));
          }
        });
      });
      req.on("error", reject);
      req.on("timeout", () => { req.destroy(); reject(new Error("Request timed out")); });
      req.end();
    });
  }

  toCanonicalEvent(raw) {
    return super.toCanonicalEvent({
      ...raw,
      color: raw.color || "#0082c9",
      providerSpecific: {
        etag: raw.etag,
        caldavUrl: raw.caldavUrl
      }
    });
  }
}
