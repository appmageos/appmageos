// A language change in an open window: text a component wrote with t() has no key on it, and stayed in
// the old language beside the parts that were drawn again.
import test from "node:test";
import assert from "node:assert/strict";
import { TranslationManager } from "../src/client/core/TranslationManager.js";

const DICTIONARIES = {
  en: { "All contacts": "All contacts", Network: "Network", Red: "Red", "{n} people": "{n} people", "{name} is off": "{name} is off", Search: "Search" },
  es: { "All contacts": "Todos los contactos", Network: "Red", Red: "Rojo", "{n} people": "{n} personas", "{name} is off": "{name} no funciona", Search: "Buscar" },
  ar: { "All contacts": "كل جهات الاتصال", Network: "الشبكة", Red: "أحمر", "{n} people": "{n} أشخاص", "{name} is off": "{name} متوقفة", Search: "بحث" },
};

const text = value => ({ nodeType: 3, nodeValue: value });
function element(attributes, ...childNodes) {
  return { nodeType: 1, childNodes, attributes, getAttribute: name => attributes[name] ?? null, hasAttribute: name => name in attributes,
    setAttribute(name, value) { attributes[name] = value; }, matches: () => Boolean(attributes["data-i18n-skip"]) };
}

function manager(language) {
  const tx = new TranslationManager({ Logger: class { info() {} warn() {} error() {} debug() {} } });
  for (const [code, words] of Object.entries(DICTIONARIES)) tx.mergeLanguageDictionary(words, code);
  tx.availableLanguages = Object.keys(DICTIONARIES).map(code => ({ code, dir: code === "ar" ? "rtl" : "ltr" }));
  tx.loadTranslations = async () => {};
  tx.currentLanguage = language;
  return tx;
}

async function shown(t, tx, body) {
  const old = globalThis.document;
  globalThis.document = { documentElement: { setAttribute() {} }, body };
  t.after(() => { globalThis.document = old; });
  tx.applyTranslations = () => {};
  return async language => { await tx.setLanguage(language, false); };
}

test("text on screen follows every change of the language, with its values", async t => {
  const tx = manager("ar");
  const all = text(`  ${tx.t("All contacts")}\n`), count = text(tx.t("{n} people", { n: 3 })), nested = text(tx.t("{name} is off", { name: tx.t("Network") }));
  const field = element({ placeholder: tx.t("Search"), "aria-label": tx.t("Search") });
  const change = await shown(t, tx, element({}, element({}, all), count, nested, field));
  await change("en");
  assert.deepEqual([all.nodeValue, count.nodeValue, nested.nodeValue], ["  All contacts\n", "3 people", "Network is off"]);
  assert.deepEqual(field.attributes, { placeholder: "Search", "aria-label": "Search" });
  await change("es");
  assert.deepEqual([all.nodeValue, count.nodeValue, nested.nodeValue], ["  Todos los contactos\n", "3 personas", "Red no funciona"]);
});

test("a finished text that is translated once more still knows where it came from", async t => {
  const tx = manager("en");
  const title = text(tx.t(tx.t("{n} people", { n: 3 })));   // the title bar translates what an app hands it
  const change = await shown(t, tx, element({}, title));
  await change("es");
  assert.equal(title.nodeValue, "3 personas");
});

test("a word that means something else in the other language is changed once", async t => {
  const tx = manager("es");
  const network = text(tx.t("Network")), colour = text(tx.t("Red"));
  const change = await shown(t, tx, element({}, network, colour));
  await change("en");
  assert.deepEqual([network.nodeValue, colour.nodeValue], ["Network", "Red"]);
});

test("what a person wrote, and what carries its own key, is left alone", async t => {
  const tx = manager("es");
  tx.t("All contacts");
  const name = text("Marta"), note = text("Todos los contactos"), marked = text("Todos los contactos");
  const change = await shown(t, tx, element({}, name, element({ "data-i18n-skip": "1" }, note), element({ "data-i18n": "All contacts" }, marked)));
  await change("en");
  assert.deepEqual([name.nodeValue, note.nodeValue, marked.nodeValue], ["Marta", "Todos los contactos", "Todos los contactos"]);
});

test("a text area's placeholder and label are translated; what is written in it is left alone", async t => {
  const tx = manager("es");
  const written = text("Red"), area = element({ placeholder: "Search", "data-i18n-placeholder": "Search", title: "Network", "aria-label": "Search" }, written);
  area.tagName = "TEXTAREA";
  area.closest = selector => (selector.split(", ").includes("textarea") ? area : null);
  const root = { querySelectorAll: selector => (/textarea|\[title\]|\[aria-label\]/u.test(selector) ? [area] : []) };
  tx.applyTranslations(root);
  assert.deepEqual([area.attributes.placeholder, area.attributes.title, area.attributes["aria-label"]], ["Buscar", "Red", "Buscar"]);
  tx.t("Network");                               // "Red" is now also a text this window was given
  const change = await shown(t, tx, element({}, area));
  await change("ar");
  assert.equal(written.nodeValue, "Red");
});

test("the memory of given texts is bounded", () => {
  const tx = manager("en");
  for (let n = 0; n < TranslationManager.GIVEN_LIMIT + 50; n++) tx.t("{n} people", { n });
  assert.equal(tx._given.size, TranslationManager.GIVEN_LIMIT);
  assert.ok(tx._given.has("5049 people"));
  tx.t("50 people");   // the oldest one, translated once more: still on screen
  tx.t("{n} people", { n: "one more" });
  assert.equal(tx._given.get("50 people")?.key, "{n} people");
});
