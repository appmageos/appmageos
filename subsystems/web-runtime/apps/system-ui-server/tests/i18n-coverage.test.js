// Translation coverage gate. Keeps every user-visible string translated in
// every supported language, and stops new hardcoded text from landing.
import test from "node:test";
import assert from "node:assert/strict";

import { checkCoverage, composedKeys, extractAllKeys, englishWordsLeft, foreignLetters, glossaryProblems, extractKeysFromContent } from "../../../../../scripts/i18n-tool.js";
import { TranslationManager } from "../src/client/core/TranslationManager.js";

test("every key used in client code is translated in every language, and no file added hardcoded text", { timeout: 60000 }, () => {
  const problems = checkCoverage();
  assert.deepEqual(problems, [], `${problems.length} translation problems; run: just check-i18n\n${problems.slice(0, 40).join("\n")}`);
});

test("a translation that is still half English is found; names, commands and placeholders are not", () => {
  const kept = { words: new Set(["AppMageOS", "chat"]), phrases: ["Client ID", "os-cfg studio"] };
  const left = (text, english, code) => englishWordsLeft(text, english, code, kept);
  assert.deepEqual(left("إنشاء the account", "Create the account", "ar"), ["the", "account"]);
  assert.deepEqual(left("a folderஐத் தேர்ந்தெடு", "Select a folder", "ta"), ["folder"]);
  assert.deepEqual(left("Keyring Database बनाएं", "Create Keyring Database", "hi"), ["Keyring", "Database"]);
  assert.deepEqual(left("Seleccionar crop area", "Select Crop Area", "es"), ["crop", "area"]);
  assert.deepEqual(left("Elige the idioma", "Choose a language", "es"), ["the"], "an English word its own text does not have");
  assert.deepEqual(left("Abre un chat de voz", "Open a voice chat", "es"), []);
  assert.deepEqual(left("Activación del equipo", "Activate this computer", "es"), [], "accents belong to the word");
  assert.deepEqual(left("معرف Client ID في AppMageOS: {name} {{count}} /usr/bin/foo app.json --user USB", "x", "ar"), []);
  assert.deepEqual(left("os-cfg studio மூலம், 10ms, file_name", "x", "ta"), []);
});

test("key extraction sees every t() receiver used by the app packages", () => {
  const keys = extractKeysFromContent(`
    localeService.t("A"); this.host.t("B"); host.t("C"); this.shell.t("D");
    t("E"); this.store?.appClient?.tx?.t("F"); split("not a key"); this.t(\`dyn \${x}\`);
    const o = { label: "crop" };`);
  assert.deepEqual([...keys].sort(), ["A", "B", "C", "D", "E", "F"]);
});

test("key extraction sees texts that reach t() through a list, a map or the server", () => {
  const keys = extractKeysFromContent(`
    const KINDS = [{ id: "approval", label: "Chat / Agent", desc: "Waiting for your OK." }, { label: "image/png", desc: "/usr/bin" }];
    const row = { label: "Power", help: "It\\'s on." };
    const CHANNEL_LABELS = { desktop: "Desktop notification", call: 'Phone call' };
    <option data-i18n="/bin/zsh (Z Shell)"> <i data-i18n="/bin/zsh">`);
  assert.deepEqual([...keys].sort(), ["/bin/zsh (Z Shell)", "Chat / Agent", "Desktop notification", "It's on.", "Phone call", "Power", "Waiting for your OK."].sort());
  assert.ok(extractAllKeys([]).includes("Unit Converter"), "the search sources are named on the server");
});

test("a key put together from a value and words is refused", () => {
  assert.equal(composedKeys('<b data-i18n="${count} Drives Pooled">').length, 1);
  assert.equal(composedKeys('<b data-i18n-title="Open ${name}">').length, 1);
  assert.equal(composedKeys('<b data-i18n="${label}"> <b data-i18n="${esc(on ? "A" : "B")}">').length, 0);
});

function manager(dict, language = "es") {
  const warnings = [];
  const tx = new TranslationManager({ Logger: class { warn(...a) { warnings.push(a); } info() {} error() {} } });
  tx.translations = dict;
  tx.currentLanguage = language;
  tx.availableLanguages = [{ code: "en", dir: "ltr" }, { code: "es", dir: "ltr" }];
  return { tx, warnings };
}

test("a missing key falls back to the key and is logged once", () => {
  const { tx, warnings } = manager({ Save: { en: "Save", es: "Guardar" } });
  assert.equal(tx.t("Save"), "Guardar");
  assert.equal(tx.t("Nope"), "Nope");
  assert.equal(tx.t("Nope"), "Nope");
  assert.deepEqual(warnings, [["translation.missing", { key: "Nope" }]]);
  assert.deepEqual(tx.getMissingKeys(), ["Nope"]);
});

test("an empty translation falls back to English instead of showing nothing", () => {
  const { tx } = manager({ Save: { en: "Save", es: "" } });
  assert.equal(tx.t("Save"), "Save");
});

test("placeholders accept {x} and {{x}}, and unknown ones are kept", () => {
  const { tx } = manager({ "Hi {name}, {{n}} new {other}": { en: "x", es: "Hola {name}, {{n}} nuevos {other}" } });
  assert.equal(tx.t("Hi {name}, {{n}} new {other}", { name: "Ana", n: 3 }), "Hola Ana, 3 nuevos {other}");
});

test("the pseudo-locale brackets every translated string, so untranslated text stands out", () => {
  const { tx } = manager({ Save: { en: "Save", es: "Guardar" } }, "en");
  tx.applyTranslations = () => {};
  tx.setPseudoLocale("en-XA");
  assert.equal(tx.t("Save"), "⟦ Save ⟧");
  tx.setPseudoLocale(null);
  assert.equal(tx.t("Save"), "Save");
  assert.throws(() => tx.setPseudoLocale("xx"), /UNSUPPORTED_PSEUDO_LOCALE/);
});

test("raw attribute text is adopted as a key only when it is one", () => {
  const { tx } = manager({ Save: { en: "Save", es: "Guardar" } });
  assert.equal(tx.hasKey("Save"), true);
  assert.equal(tx.hasKey("Guardar"), false, "already-translated text must not become a key");
  assert.equal(tx.hasKey("My holiday photos"), false, "user content must not become a key");
});

test("every way components reach the translator translates (appClient.t, .translationManager, .translate)", async () => {
  // Helpers in Contacts, Calendar and Settings called these; they did not exist,
  // so those helpers silently returned English in every language.
  const { ApplicationClient } = await import("../src/client/core/ApplicationClient.js");
  const { tx } = manager({ Save: { en: "Save", es: "Guardar" } }, "es");
  const client = Object.create(ApplicationClient.prototype);
  client.tx = tx;
  assert.equal(client.t("Save"), "Guardar");
  assert.equal(client.translationManager.t("Save"), "Guardar");
  assert.equal(client.translationManager.translate("Save"), "Guardar");
});

test("key extraction sees both branches of t(condition ? \"A\" : \"B\") and tr() helpers", () => {
  const keys = extractKeysFromContent(`this.t(busy ? "Loading contacts..." : 'No contacts match filters'); tr("Inbox is empty");`);
  assert.ok(keys.has("Loading contacts..."));
  assert.ok(keys.has("No contacts match filters"));
  assert.ok(keys.has("Inbox is empty"));
});

test("one word for one thing: a term has the glossary's word, and one label has one translation", () => {
  const glossary = {
    terms: [
      { en: ["app"], es: { use: "aplicación", not: ["app", "apps"] }, ta: { use: "செயலி", not: ["பயன்பாட"] }, except: { "app-data": "A name." } },
    ],
    sameLabel: { Format: "The format of a file; \"Format...\" formats a disk." },
  };
  const dicts = (es, ta) => ({
    en: Object.fromEntries(Object.keys(es).map(key => [key, key])),
    es,
    ta: { ...es, ...ta },
  });
  const good = { "Open app": "Abrir aplicación", "app-data": "app-data", "Disk usage": "Uso", "Open {app}": "Abrir {app}", Format: "Formato", "Format...": "Formatear..." };
  assert.deepEqual(glossaryProblems(dicts(good, { "Disk usage": "வட்டுப் பயன்பாடு" }), glossary), [], "a term's other meaning, a placeholder and a stated reason are fine");

  const wrong = glossaryProblems(dicts({ "Hide apps": "Ocultar apps" }, { "Hide apps": "பயன்பாடுகளை மறை" }), glossary);
  assert.equal(wrong.length, 2, wrong.join("\n"));
  assert.match(wrong[0], /es\.json says "apps" .* "aplicación"/u);
  assert.match(wrong[1], /ta\.json says "பயன்பாட"/u);

  const twice = glossaryProblems(dicts({ "Attach Files": "Adjuntar archivos", "Attach files…": "Añadir ficheros…" }, {}), { terms: [], sameLabel: {} });
  assert.match(twice[0], /translates one label in 2 ways/u);
  assert.deepEqual(glossaryProblems(dicts({ "Attach Files": "Adjuntar archivos", "Attach files…": "Adjuntar archivos…" }, {}), { terms: [], sameLabel: {} }), []);
});

test("letters of another script inside a translation are found", () => {
  assert.deepEqual(foreignLetters("নিलंबित करें", "hi").slice(0, 1), ["ন"], "a Bengali letter in a Hindi word");
  assert.deepEqual(foreignLetters("निलंबित करें π ≤ Wi-Fi", "hi"), []);
  assert.deepEqual(foreignLetters("إيقاف (α)", "ar"), []);
  assert.deepEqual(foreignLetters("Año, corazón…", "es"), []);
});
