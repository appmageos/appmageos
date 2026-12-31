// With the system in Spanish the launcher found no app by its Spanish name, only by the English one, and answered in English.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import OmniSearchService from "../src/server/services/OmniSearchService.js";
import { AppsSearchProvider } from "../src/server/search/providers/AppsSearchProvider.js";
import { SettingsSearchProvider } from "../src/server/search/providers/SettingsSearchProvider.js";
import { SystemActionsSearchProvider } from "../src/server/search/providers/SystemActionsSearchProvider.js";

const APPS = [["Files", "System"], ["Calculator", "Utilities"], ["Browser", "Internet"], ["Phone", "Communication"], ["Calendar", "Office"]]
  .map(([name, category]) => ({ id: `org.appmage.${name}`, name, category, aliases: name === "Files" ? ["explorer"] : [] }));
const server = (language) => ({ getService: async (name) => ({
  DesktopAppRegistryService: { getApps: async () => APPS },
  OSConfigurationService: { getSettings: async (key) => (key === "locale" ? { language } : null) }
})[name] || null });
const first = async (Provider, language, query) => (await new Provider(server(language)).search(query)).sort((a, b) => b.score - a.score)[0];

for (const language of ["en", "es", "ar", "ta", "hi"]) {
  test(`${language}: an app is found by its own and its English name, and shown by its own`, async () => {
    const words = JSON.parse(await readFile(new URL(`../src/client/i18n/${language}.json`, import.meta.url), "utf8"));
    for (const { name, id } of APPS) {
      for (const query of [words[name], words[name].slice(0, 4), name, name.toUpperCase()]) {
        const results = await new AppsSearchProvider(server(language)).search(query);
        const found = results.find((item) => item.payload.appId === id);
        assert.ok(found, `${query} finds ${name}`);
        assert.equal(found.title, words[name]);
      }
    }
  });
}

test("an accent left out still finds it", async () => {
  assert.equal((await first(AppsSearchProvider, "es", "telefono")).title, "Teléfono");
  assert.equal((await first(AppsSearchProvider, "es", "explorer")).payload.appId, "org.appmage.Files");
});

test("settings and system actions too", async () => {
  const words = JSON.parse(await readFile(new URL("../src/client/i18n/es.json", import.meta.url), "utf8"));
  for (const query of ["impresoras", "printers"]) {
    const item = await first(SettingsSearchProvider, "es", query);
    assert.deepEqual([item.payload.tab, item.title], ["printers", "Impresoras"]);
  }
  for (const query of [words["Lock Screen"], "lock screen"]) assert.equal((await first(SystemActionsSearchProvider, "es", query)).rawId, "lock");
});

test("the whole search answers a translated name with that app first", async () => {
  const service = new OmniSearchService(server("es"));
  await service.initialize();
  const { results } = await service.query({ query: "calculadora" });
  assert.equal(results[0].payload.appId, "org.appmage.Calculator");
  await service.destroy();
});
