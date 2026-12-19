import { describe, test, expect, beforeEach } from "bun:test";
import OmniSearchService from "../src/server/services/OmniSearchService.js";
import DesktopAppRegistryService from "../src/server/services/DesktopAppRegistryService.js";

function createMockAppServer() {
  const services = new Map();
  const events = new Map();
  const socketEmits = [];

  const mockServer = {
    getService: async (name) => {
      if (services.has(name)) return services.get(name);
      if (name === "OSIdentityService") {
        return {
          getCurrentUser: () => ({ name: "appmage", username: "appmage", uid: "1000", home: "/home/appmage" })
        };
      }
      if (name === "OSProcessService") {
        return {
          launchUserCommand: async (cmd) => ({ success: true, pid: 1234, command: cmd })
        };
      }
      if (name === "DesktopShortcutService") {
        return {
          execute: async (action) => ({ success: true, action })
        };
      }
      if (name === "OSConfigurationService") {
        return {
          getSettings: async () => ({
            providers: {
              apps: { enabled: true },
              settings: { enabled: true },
              contacts: { enabled: true },
              system: { enabled: true },
              files: { enabled: true },
              calculator: { enabled: true }
            }
          })
        };
      }
      if (name === "UnifiedContactsService") {
        return {
          searchContacts: async (q) => [
            {
              id: "contact_bob",
              displayName: "Bob Miller",
              phoneNumbers: [{ value: "+1-555-987-6543" }],
              emails: [{ value: "bob@example.com" }],
              organization: "AppMage Design",
              accountProvider: "google"
            }
          ]
        };
      }
      return null;
    },
    getEventManager: () => ({
      on: () => {},
      emit: (evt, data) => {
        if (!events.has(evt)) events.set(evt, []);
        events.get(evt).push(data);
      }
    }),
    io: {
      emit: (evt, data) => {
        socketEmits.push({ evt, data });
      },
      to: () => ({
        emit: (evt, data) => {
          socketEmits.push({ evt, data });
        }
      })
    }
  };

  return { mockServer, services, events, socketEmits };
}

describe("OmniSearch Cross-App Deep Links & Seams", () => {
  let omniSearch;
  let appRegistry;
  let mock;

  beforeEach(async () => {
    mock = createMockAppServer();
    appRegistry = new DesktopAppRegistryService(mock.mockServer, { watch: false, manifestPath: "/nonexistent/manifest.json" });
    await appRegistry.initialize();
    mock.services.set("DesktopAppRegistryService", appRegistry);

    omniSearch = new OmniSearchService(mock.mockServer);
    await omniSearch.initialize();
    mock.services.set("OmniSearchService", omniSearch);
  });

  test("Settings deep link opens Settings to specific panel", async () => {
    const searchRes = await omniSearch.query({ query: "bluetooth" });
    const settingsItem = searchRes.results.find(r => r.category === "Settings");
    expect(settingsItem).toBeDefined();
    expect(settingsItem.payload.tab).toBe("bluetooth");

    const execRes = await omniSearch.executeAction({
      providerId: settingsItem.providerId,
      itemId: settingsItem.rawId,
      actionId: "default",
      payload: settingsItem.payload
    });

    expect(execRes.success).toBe(true);
    expect(execRes.mode).toBe("component");

    const openTabEmit = mock.socketEmits.find(e => e.evt === "app:open-tab");
    expect(openTabEmit).toBeDefined();
    expect(openTabEmit.data.appId).toBe("org.appmage.Settings");
    expect(openTabEmit.data.tab).toBe("bluetooth");
  });

  test("Contact Call action launches Phone with tel: URI", async () => {
    const searchRes = await omniSearch.query({ query: "Bob" });
    const contactItem = searchRes.results.find(r => r.category === "Contacts");
    expect(contactItem).toBeDefined();

    const execRes = await omniSearch.executeAction({
      providerId: contactItem.providerId,
      itemId: contactItem.rawId,
      actionId: "call",
      payload: contactItem.payload
    });

    expect(execRes.success).toBe(true);
    const openTabEmit = mock.socketEmits.find(e => e.evt === "app:open-tab" && e.data.appId === "org.appmage.Phone");
    expect(openTabEmit).toBeDefined();
    expect(openTabEmit.data.url).toContain("tel:");
  });

  test("Contact Chat action launches Chat with contactId", async () => {
    const searchRes = await omniSearch.query({ query: "Bob" });
    const contactItem = searchRes.results.find(r => r.category === "Contacts");

    const execRes = await omniSearch.executeAction({
      providerId: contactItem.providerId,
      itemId: contactItem.rawId,
      actionId: "chat",
      payload: contactItem.payload
    });

    expect(execRes.success).toBe(true);
    const openTabEmit = mock.socketEmits.find(e => e.evt === "app:open-tab" && e.data.appId === "org.appmage.Chat");
    expect(openTabEmit).toBeDefined();
    expect(openTabEmit.data.contactId).toBe("contact_bob");
  });

  test("Contact Email action launches Mail with to recipient", async () => {
    const searchRes = await omniSearch.query({ query: "Bob" });
    const contactItem = searchRes.results.find(r => r.category === "Contacts");

    const execRes = await omniSearch.executeAction({
      providerId: contactItem.providerId,
      itemId: contactItem.rawId,
      actionId: "email",
      payload: contactItem.payload
    });

    expect(execRes.success).toBe(true);
    const openTabEmit = mock.socketEmits.find(e => e.evt === "app:open-tab" && e.data.appId === "org.appmage.Mail");
    expect(openTabEmit).toBeDefined();
    expect(openTabEmit.data.to).toBe("bob@example.com");
  });

  test("Contact Schedule Event action launches Calendar with quickCreate and attendee", async () => {
    const searchRes = await omniSearch.query({ query: "Bob" });
    const contactItem = searchRes.results.find(r => r.category === "Contacts");

    const execRes = await omniSearch.executeAction({
      providerId: contactItem.providerId,
      itemId: contactItem.rawId,
      actionId: "event",
      payload: contactItem.payload
    });

    expect(execRes.success).toBe(true);
    const openTabEmit = mock.socketEmits.find(e => e.evt === "app:open-tab" && e.data.appId === "org.appmage.Calendar");
    expect(openTabEmit).toBeDefined();
    expect(openTabEmit.data.tab).toBe("quickCreate");
  });
});
