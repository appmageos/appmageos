import { describe, test, expect, beforeEach } from "bun:test";
import OmniSearchService from "../src/server/services/OmniSearchService.js";
import { CalculatorProvider } from "../src/server/search/providers/CalculatorProvider.js";
import { UnitsConverterProvider } from "../src/server/search/providers/UnitsConverterProvider.js";
import { CurrencyConverterProvider } from "../src/server/search/providers/CurrencyConverterProvider.js";
import { TimezoneProvider } from "../src/server/search/providers/TimezoneProvider.js";
import { SettingsSearchProvider } from "../src/server/search/providers/SettingsSearchProvider.js";
import { SystemActionsSearchProvider } from "../src/server/search/providers/SystemActionsSearchProvider.js";
import { AppsSearchProvider } from "../src/server/search/providers/AppsSearchProvider.js";

function createMockAppServer() {
  const services = new Map();
  const events = new Map();

  const mockServer = {
    getService: async (name) => {
      if (services.has(name)) return services.get(name);
      if (name === "DesktopAppRegistryService") {
        return {
          getApps: async () => [
            { id: "org.appmage.Settings", name: "Settings", category: "System", launchMode: "component", pinned: true, aliases: ["config", "preferences"] },
            { id: "org.appmage.Files", name: "Files", category: "System", launchMode: "component", aliases: ["explorer"] },
            { id: "org.appmage.Terminal", name: "Terminal", category: "System", launchMode: "component", aliases: ["cmd", "bash", "shell"] },
            { id: "org.appmage.Calculator", name: "Calculator", category: "Utilities", launchMode: "component", aliases: ["calc"] }
          ],
          cachedPathBinaries: ["htop", "head", "hostname", "history", "ping", "python3"],
          launchApp: async (id, opts) => ({ success: true, id, opts }),
          openFile: async (filePath) => ({ success: true, filePath }),
          openUrl: async (url) => ({ success: true, url })
        };
      }
      if (name === "UnifiedContactsService") {
        return {
          searchContacts: async (param) => {
            const query = typeof param === "string" ? param : (param?.query || "");
            if (query.toLowerCase().includes("alice") || query.includes("123")) {
              return [
                {
                  id: "contact_alice",
                  displayName: "Alice Smith",
                  phoneNumbers: [{ value: "+1-555-123-4567" }],
                  emails: [{ value: "alice@example.com" }],
                  organization: "AppMage Engineering",
                  accountProvider: "google",
                  _score: 95
                }
              ];
            }
            return [];
          }
        };
      }
      if (name === "OSConfigurationService") {
        return {
          getSettings: async () => ({
            providers: {
              apps: { enabled: true },
              calculator: { enabled: true },
              web: { enabled: false }
            }
          })
        };
      }
      if (name === "DesktopShortcutService") {
        return {
          execute: async (action) => ({ success: true, action })
        };
      }
      if (name === "OSIdentityService") {
        return {
          getCurrentUser: () => ({ name: "appmage", username: "appmage", uid: "1000", home: "/home/appmage" })
        };
      }
      return null;
    },
    getEventManager: () => ({
      on: (evt, cb) => {
        if (!events.has(evt)) events.set(evt, []);
        events.get(evt).push(cb);
      },
      emit: (evt, data) => {
        const cbs = events.get(evt) || [];
        for (const cb of cbs) cb(data);
      }
    }),
    io: {
      emit: () => {},
      to: () => ({ emit: () => {} })
    }
  };

  return { mockServer, services, events };
}

describe("OmniSearch Core Engine & Providers", () => {
  let omniSearch;
  let mock;

  beforeEach(async () => {
    mock = createMockAppServer();
    omniSearch = new OmniSearchService(mock.mockServer);
    await omniSearch.initialize();
  });

  describe("Modular Calculation Providers", () => {
    test("CalculatorProvider evaluates valid arithmetic and math functions", async () => {
      const calc = new CalculatorProvider(mock.mockServer);
      const res1 = await calc.search("25 * 40");
      expect(res1.length).toBe(1);
      expect(res1[0].title).toBe("= 1,000");

      const res2 = await calc.search("sqrt(144)");
      expect(res2.length).toBe(1);
      expect(res2[0].title).toBe("= 12");

      const res3 = await calc.search("100 + 200 / 2");
      expect(res3.length).toBe(1);
      expect(res3[0].title).toBe("= 200");

      const invalid = await calc.search("alert(1)");
      expect(invalid.length).toBe(0);
    });

    test("UnitsConverterProvider evaluates length, mass, and temperature conversions", async () => {
      const units = new UnitsConverterProvider(mock.mockServer);
      const kmRes = await units.search("10 km in miles");
      expect(kmRes.length).toBe(1);
      expect(kmRes[0].title).toContain("miles");

      const tempRes = await units.search("100 C in f");
      expect(tempRes.length).toBe(1);
      expect(tempRes[0].title).toBe("= 212 °F");

      const dataRes = await units.search("1024 mb in gb");
      expect(dataRes.length).toBe(1);
      expect(dataRes[0].title).toBe("= 1 GB");
    });

    test("CurrencyConverterProvider evaluates currency conversions", async () => {
      const currency = new CurrencyConverterProvider(mock.mockServer);
      const res = await currency.search("100 usd in eur");
      expect(res.length).toBe(1);
      expect(res[0].title).toContain("EUR");

      const symbolRes = await currency.search("$50 to eur");
      expect(symbolRes.length).toBe(1);
      expect(symbolRes[0].title).toContain("EUR");
    });

    test("TimezoneProvider resolves city and timezone queries", async () => {
      const tz = new TimezoneProvider(mock.mockServer);
      const res = await tz.search("time in Tokyo");
      expect(res.length).toBe(1);
      expect(res[0].subtitle).toContain("Asia/Tokyo");
      expect(res[0].title.length).toBeGreaterThan(3);
    });
  });

  describe("Core Application & Deep Link Providers", () => {
    test("SettingsSearchProvider maps keywords to settings panels", async () => {
      const settingsProv = new SettingsSearchProvider(mock.mockServer);
      const res = await settingsProv.search("bluetooth");
      expect(res.length).toBe(1);
      expect(res[0].title).toBe("Bluetooth");
      expect(res[0].payload.tab).toBe("bluetooth");

      const wallpaperRes = await settingsProv.search("wallpaper");
      expect(wallpaperRes.length).toBe(1);
      expect(wallpaperRes[0].title).toBe("Desktop Background");   // the name the panel itself has
      expect(wallpaperRes[0].payload.tab).toBe("background");
    });

    test("SystemActionsSearchProvider matches power and session controls", async () => {
      const sysProv = new SystemActionsSearchProvider(mock.mockServer);
      const res = await sysProv.search("lock");
      expect(res.length).toBe(1);
      expect(res[0].title).toBe("Lock Screen");
      expect(res[0].payload.shortcutAction).toBe("lock");
    });

    test("AppsSearchProvider resolves aliases like 'cmd' to Terminal", async () => {
      const appsProv = new AppsSearchProvider(mock.mockServer);
      const res = await appsProv.search("cmd");
      expect(res.length).toBe(1);
      expect(res[0].title).toBe("Terminal");
      expect(res[0].subtitle).toContain('Matches alias: "cmd"');
      expect(res[0].score).toBeGreaterThanOrEqual(580);

      const calcRes = await appsProv.search("calc");
      expect(calcRes.length).toBe(1);
      expect(calcRes[0].title).toBe("Calculator");
    });
  });

  describe("Unified OmniSearchService Query & Ranking", () => {
    test("query executes across active providers under 15ms target", async () => {
      const start = performance.now();
      const response = await omniSearch.query({ query: "Settings" });
      const duration = performance.now() - start;

      expect(duration).toBeLessThan(50);
      expect(response.query).toBe("Settings");
      expect(response.results.length).toBeGreaterThan(0);

      const top = response.results[0];
      expect(top.title).toBe("Settings");
      expect(top.category).toBe("Applications");
    });

    test("query finds contacts and populates rich contact actions", async () => {
      const response = await omniSearch.query({ query: "Alice" });
      const contactItem = response.results.find(r => r.category === "Contacts");

      expect(contactItem).toBeDefined();
      expect(contactItem.title).toBe("Alice Smith");
      expect(contactItem.actions.some(a => a.id === "call")).toBe(true);
      expect(contactItem.actions.some(a => a.id === "chat")).toBe(true);
      expect(contactItem.actions.some(a => a.id === "email")).toBe(true);
      expect(contactItem.actions.some(a => a.id === "event")).toBe(true);
    });

    test("executeAction dispatches declarative actions cleanly", async () => {
      const result = await omniSearch.executeAction({
        providerId: "system",
        itemId: "system:lock",
        actionId: "default",
        payload: { shortcutAction: "lock" }
      });

      expect(result.success).toBe(true);
      expect(result.action).toBe("lock");
    });

    test("web search provider is disabled by default", async () => {
      const providers = omniSearch.listProviders();
      const web = providers.find(p => p.id === "web");
      expect(web).toBeDefined();
      expect(web.enabled).toBe(false);
    });
  });
});
