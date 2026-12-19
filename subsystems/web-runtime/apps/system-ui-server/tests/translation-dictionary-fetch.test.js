import test from "node:test";
import assert from "node:assert/strict";
import { TranslationManager } from "../src/client/core/TranslationManager.js";

// Every window fetched the 288 KB English dictionary after the
// session handshake, and again after start-up, plus a missing legacy file.

function withFetch(handler, run) {
  const original = globalThis.fetch;
  const urls = [];
  globalThis.fetch = async url => { urls.push(String(url)); return handler(String(url)); };
  return Promise.resolve(run(urls)).finally(() => { globalThis.fetch = original; });
}

const appClient = { Logger: class { info() {} warn() {} error() {} debug() {} } };
const json = body => ({ ok: true, json: async () => body });

test("the English dictionary is requested when the client is created and fetched once per window", () =>
  withFetch(() => json({ Hello: "Hello" }), async urls => {
    const tx = new TranslationManager(appClient);
    assert.deepEqual(urls, ["/i18n/en.json"], "the fetch starts before initialize()");
    tx.translationFiles = [];
    await tx.loadTranslations("en", false);
    await tx.loadTranslations("en", false);
    assert.deepEqual(urls, ["/i18n/en.json"]);
    assert.equal(tx.translations.Hello?.en, "Hello");
  }));

test("a failed dictionary fetch is retried by the next load", () =>
  withFetch(() => ({ ok: false, json: async () => null }), async urls => {
    const tx = new TranslationManager(appClient);
    tx.translationFiles = [];
    await tx.loadTranslations("en", false);
    await tx.loadTranslations("en", false);
    assert.ok(urls.filter(url => url === "/i18n/en.json").length >= 2);
  }));

test("no legacy translation file is loaded unless the config names one", () =>
  withFetch(() => json({}), async urls => {
    const tx = new TranslationManager(appClient);
    tx.appClient.config = {};
    tx.loadUserLanguage = () => { tx.currentLanguage = "en"; };
    tx.initializeSelectors = () => {};
    tx.appClient.events = { fireLocal() {}, local: { on() {} } };
    tx.applyTranslations = () => {};
    await tx.initialize();
    assert.deepEqual(tx.translationFiles, []);
    assert.ok(!urls.some(url => url.includes("app-translations")));
  }));

// 2026-12-09: the Assistant switches the language through setting:locale.language; the server's
// SETTINGS_CHANGED must redraw every window in it, live, without a new login.
test("a locale settings change switches the window's language live, with direction", () =>
  withFetch(url => json(url.endsWith("/ta.json") ? { Settings: "அமைப்புகள்" } : url.endsWith("/ar.json") ? { Settings: "الإعدادات" } : { Settings: "Settings" }), async () => {
    const attrs = {};
    const original = globalThis.document;
    globalThis.document = { documentElement: { setAttribute: (k, v) => { attrs[k] = v; } } };
    try {
      const tx = new TranslationManager({ ...appClient, events: { local: { emit() {} } } });
      tx.translationFiles = [];
      tx.applyTranslations = () => {};
      tx.availableLanguages = [{ code: "en", dir: "ltr" }, { code: "ta", dir: "ltr" }, { code: "ar", dir: "rtl" }];
      tx.currentLanguage = "en";
      // The old default stored a full locale: it is English, not "language not found".
      assert.equal(await tx.onLocaleSettings({ name: "locale", settings: { language: "en_US.UTF-8" } }), null);
      assert.equal(await tx.onLocaleSettings({ name: "appearance", settings: { language: "ta" } }), null);
      assert.equal(await tx.onLocaleSettings({ name: "locale", settings: { language: "ta" } }), "ta");
      assert.deepEqual([tx.currentLanguage, tx.t("Settings"), attrs.lang, attrs.dir], ["ta", "அமைப்புகள்", "ta", "ltr"]);
      assert.equal(await tx.onLocaleSettings({ name: "locale", settings: { language: "ta", use24h: false } }), null, "the clock alone does not reload");
      assert.equal(await tx.onLocaleSettings({ name: "locale", settings: { language: "ar" } }), "ar");
      assert.equal(attrs.dir, "rtl");
      assert.equal(await tx.onLocaleSettings({ name: "locale", settings: { language: "en" } }), "en");
      assert.deepEqual([tx.t("Settings"), attrs.dir], ["Settings", "ltr"]);
    } finally {
      globalThis.document = original;
    }
  }));
