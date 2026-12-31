// The words that find an app ("printers", "music") were English only: "impresoras" found no Print Queue.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { AppsSearchProvider } from "../src/server/search/providers/AppsSearchProvider.js";
import DesktopAppRegistryService from "../src/server/services/DesktopAppRegistryService.js";
import { validSearchWords } from "../../../../../scripts/lib/app-package-manifests.mjs";

const apps = new URL("../../", import.meta.url);
const manifests = [];
for (const directory of await readdir(apps)) {
  const text = await readFile(new URL(`${directory}/app.json`, apps), "utf8").catch(() => null);
  if (text) manifests.push(JSON.parse(text));
}
const search = async (language, query, list = manifests) => (await new AppsSearchProvider({ getService: async name => ({
  DesktopAppRegistryService: { getApps: async () => list },
  OSConfigurationService: { getSettings: async () => ({ language }) }
})[name] || null }).search(query)).sort((a, b) => b.score - a.score);

test("every app with search words has them in every language of the system", () => {
  const missing = manifests.filter(app => app.aliases?.length).flatMap(app => ["es", "ar", "ta", "hi"].filter(language => !app.searchWords?.[language]?.length).map(language => `${app.id} ${language}`));
  assert.deepEqual(missing, []);
  assert.ok(manifests.every(app => validSearchWords(app.searchWords)));
  for (const words of [[], { es: "x" }, { Spanish: ["x"] }, { es: [""] }, { es: [" x"] }]) assert.equal(Boolean(validSearchWords(words)) && !Array.isArray(words), false, JSON.stringify(words));
});

test("an app is found by a word of the person's language, and the match is explained in it", async () => {
  for (const [language, query, name] of [["es", "impresoras", "Print Queue"], ["es", "musica", "Media"], ["es", "hojas de", "Office"], ["ar", "طابعة", "Print Queue"], ["ar", "إنترنت", "Browser"],
    ["ta", "இணையம்", "Browser"], ["ta", "பாடல்கள்", "Media"], ["hi", "गाने", "Media"], ["hi", "फ़ोल्डर", "Files"], ["en", "printers", "Print Queue"], ["es", "printers", "Print Queue"]]) {
    const [found] = await search(language, query);
    assert.equal(found?.payload.appId, manifests.find(app => app.name === name).id, `${language} ${query}`);
  }
  const [printers] = await search("es", "impresoras");
  assert.match(printers.subtitle, /«impresoras»/u);
});

test("each word finds its app in that language, also when another app shares it", async () => {
  for (const app of manifests) for (const [language, words] of Object.entries(app.searchWords || {})) for (const word of words) {
    assert.ok((await search(language, word)).some(item => item.payload.appId === app.id), `${app.id} ${language} ${word}`);
  }
});

test("installed programs bring their name and words in other languages", async () => {
  const folder = await mkdtemp(path.join(os.tmpdir(), "search-words-"));
  try {
    const file = path.join(folder, "org.example.Chess.desktop");
    await writeFile(file, "[Desktop Entry]\nName=Chess\nName[es]=Ajedrez\nName[pt_BR]=Xadrez\nKeywords=board;\nKeywords[es]=tablero;juego;\nExec=chess\nType=Application\n");
    const registry = Object.assign(Object.create(DesktopAppRegistryService.prototype), { log: { error() {} } });
    const entry = await registry.parseDesktopFile(file);
    assert.deepEqual([entry.name, entry.searchWords], ["Chess", { es: ["Ajedrez", "tablero", "juego"], pt: ["Xadrez"] }]);
    assert.equal((await search("es", "ajedrez", [entry]))[0].title, "Chess");
    assert.deepEqual(await search("en", "ajedrez", [entry]), []);
  } finally { await rm(folder, { recursive: true, force: true }); }
});
