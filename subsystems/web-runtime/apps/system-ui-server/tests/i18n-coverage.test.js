// Translation coverage gate. Keeps every user-visible string translated in
// every supported language, and stops new hardcoded text from landing.
import test from "node:test";
import assert from "node:assert/strict";

import { checkCoverage, extractKeysFromContent } from "../../../../../scripts/i18n-tool.js";
import { TranslationManager } from "../src/client/core/TranslationManager.js";

test("every key used in client code is translated in every language, and no file added hardcoded text", { timeout: 60000 }, () => {
  const problems = checkCoverage();
  assert.deepEqual(problems, [], `${problems.length} translation problems; run: just check-i18n\n${problems.slice(0, 40).join("\n")}`);
});

test("key extraction sees every t() receiver used by the app packages", () => {
  const keys = extractKeysFromContent(`
    localeService.t("A"); this.host.t("B"); host.t("C"); this.shell.t("D");
    t("E"); this.store?.appClient?.tx?.t("F"); split("not a key"); this.t(\`dyn \${x}\`);
    const o = { label: "crop" };`);
  assert.deepEqual([...keys].sort(), ["A", "B", "C", "D", "E", "F"]);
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
