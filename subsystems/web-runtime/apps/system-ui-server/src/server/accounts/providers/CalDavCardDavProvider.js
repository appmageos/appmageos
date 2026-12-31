import { accountServerUrl } from "../accountPrivacy.js";
import { BaseAccountProvider } from "../BaseAccountProvider.js";
import { isExplicitRejection } from "../accountFailure.js";
import { CalDavCalendars } from "../calendars/CalDavCalendars.js";
import { provideCalendars } from "../calendars/provideCalendars.js";
import { CardDavContacts, provideContacts } from "../contacts/CardDavContacts.js";

export default class CalDavCardDavProvider extends BaseAccountProvider {
  static id = "caldav-carddav";
  static name = "CalDAV Calendar & CardDAV Contacts";
  static icon = "bi bi-calendar-week-fill";
  static category = "standard_protocols";
  static supportedServices = ["calendar", "contacts"];
  static authMode = "credentials";
  static authType = "credentials";
  static capabilities = ["calendar", "contacts"];

  calendars = provideCalendars(this, new CalDavCalendars({ log: this.log }));
  contacts = provideContacts(this, new CardDavContacts({ log: this.log }));

  getAuthSpec() {
    return {
      type: "form_fields",
      fields: [
        { name: "serverUrl", label: "CalDAV/CardDAV Server URL", type: "url", placeholder: "https://dav.example.com", required: true },
        { name: "username", label: "Username", type: "text", required: true },
        { name: "password", label: "Password", type: "password", required: true }
      ]
    };
  }

  async validateCredentials(payload) {
    if (!payload?.serverUrl || !payload?.username || !payload?.password) {
      throw new Error("Missing CalDAV/CardDAV connection credentials");
    }
    return true;
  }

  async verifyConnection(account, credentials) {
    const creds = credentials || {};
    const serverUrl = creds.serverUrl || account.config?.serverUrl;
    const username = creds.username || account.username;
    const password = creds.password;

    if (!serverUrl || !username || !password) {
      return {
        healthy: false,
        status: "action_required",
        message: "Missing server URL or credentials",
        services: {
          calendar: { healthy: false, status: "action_required" },
          contacts: { healthy: false, status: "action_required" }
        },
        latencyMs: 0
      };
    }

    const startTime = Date.now();
    try {
      const parsed = accountServerUrl(serverUrl);
      const mod = parsed.protocol === "https:" ? await import("https") : await import("http");
      const authHeader = "Basic " + Buffer.from(`${username}:${password}`).toString("base64");

      await new Promise((resolve, reject) => {
        const req = mod.default.request(parsed, {
          method: "OPTIONS",
          headers: {
            "Authorization": authHeader,
            "User-Agent": "AppMageOS-AccountService/1.0"
          },
          timeout: 8000
        }, (res) => {
          if (res.statusCode >= 200 && res.statusCode < 400) resolve(true);
          else if (res.statusCode === 401 || res.statusCode === 403) reject(Object.assign(new Error("Authentication failed (401/403)"), { status: res.statusCode }));
          else resolve(true); // Server responded
        });
        req.on("error", reject);
        req.on("timeout", () => { req.destroy(); reject(new Error("Request timed out")); });
        req.end();
      });

      // Any web server answers: whether there are calendars and contacts at this address is asked too.
      const missing = (service, ask) => (account.services?.[service]?.enabled === false ? false : ask({ serverUrl, username, password }).then(() => false, (error) => { if (error.status === 404) return true; throw error; }));
      const [noCalendars, noContacts] = await Promise.all([missing("calendar", (creds) => this.calendars.fetchCalendars(creds)), missing("contacts", (creds) => this.contacts.check(creds))]);
      const latencyMs = Date.now() - startTime;
      return {
        healthy: true,
        status: "connected",
        user: username,
        services: {
          calendar: noCalendars ? { healthy: false, status: "action_required", error: "No calendars were found at this address" } : { healthy: true, status: "connected", lastChecked: new Date().toISOString() },
          contacts: noContacts ? { healthy: false, status: "action_required", error: "No contacts were found at this address" } : { healthy: true, status: "connected", lastChecked: new Date().toISOString() }
        },
        latencyMs
      };
    } catch (err) {
        // No answer at all is not an account failure (First-Run spec §2 rule 6): only
        // the provider rejecting the credentials marks the account; the caller keeps it as is.
        if (!isExplicitRejection(err)) throw err;
      return {
        healthy: false,
        status: "action_required",
        message: `DAV server probe failed: ${err.message}`,
        services: {
          calendar: { healthy: false, status: "action_required", error: err.message },
          contacts: { healthy: false, status: "action_required", error: err.message }
        },
        latencyMs: Date.now() - startTime
      };
    }
  }
}
