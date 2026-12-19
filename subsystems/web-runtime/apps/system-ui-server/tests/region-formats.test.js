// Regional formats: an English speaker in India gets en_IN dates, numbers and
// currency, not en_US. The formats follow the time zone's country in the chosen language, only from
// locales the system has; the session puts them in LC_TIME..LC_PAPER; Settings checks the value.
import test from "node:test";
import assert from "node:assert/strict";
import {
  formatsLocaleFor, countryForZone, formatsTag, normalizeFormatsLocale, formatsPlace, formatsSample, formatOptions,
  searchFormats, defaultFormatGroups, renderFormatsPicker, FormatsPickerController, watchSessionFormats, sessionFormatsTag, resetSessionFormats,
} from "../src/client/components/OsRegionFormats.js";
import { formatsLocaleFor as envFormats, systemFormatsFrom, FORMAT_CATEGORIES } from "../src/server/helpers/os-config/PosixLocale.js";
import { localeEnvironmentFile } from "../src/server/helpers/os-config/NativePreferences.js";
import { checkSettingValue, valueSchema, settingSpec, loadSettingsSchema, schemaDrift } from "../src/server/helpers/os-config/SettingsSchema.js";
import OSConfigurationService from "../src/server/services/OSConfigurationService.js";

// The image's generated locales for its UI languages (scripts/image-size-guard.py locale-gen), a slice.
const AVAILABLE = ["en_GB.UTF-8", "en_IN.UTF-8", "en_US.UTF-8", "en_AU.UTF-8", "es_ES.UTF-8", "es_MX.UTF-8", "es_US.UTF-8", "hi_IN.UTF-8", "ta_IN.UTF-8", "ta_LK.UTF-8", "ar_EG.UTF-8", "ar_AE.UTF-8"];
const ROWS = [
  { zone: "Asia/Kolkata", countryCodes: ["IN"] }, { zone: "Europe/London", countryCodes: ["GB"] },
  { zone: "America/Mexico_City", countryCodes: ["MX"] }, { zone: "America/New_York", countryCodes: ["US"] },
  { zone: "Asia/Tokyo", countryCodes: ["JP"] }, { zone: "Asia/Dubai", countryCodes: ["AE"] },
];
const derive = (language, zone, available = AVAILABLE) => formatsLocaleFor({ language, country: countryForZone(zone, ROWS), available });

test("formats follow the time zone's country in the chosen language", () => {
  assert.deepEqual(derive("en_US.UTF-8", "Asia/Kolkata"), { locale: "en_IN.UTF-8", country: "IN", wanted: "IN", exact: true });
  assert.equal(derive("en_US.UTF-8", "Europe/London").locale, "en_GB.UTF-8");
  assert.equal(derive("es_ES.UTF-8", "America/Mexico_City").locale, "es_MX.UTF-8");
  assert.equal(derive("en", "Asia/Kolkata").locale, "en_IN.UTF-8", "Settings stores the short code");
  assert.equal(derive("ar_EG.UTF-8", "Asia/Dubai").locale, "ar_AE.UTF-8");
  assert.equal(derive("en_US.UTF-8", "UTC").locale, "en_US.UTF-8", "no country: the language's own");
  assert.equal(countryForZone("Asia/Calcutta", ROWS), "IN", "an old zone name");
  assert.equal(countryForZone("Europe/Berlin", null), "DE", "without the table, a country's main zone");
});

test("a country's formats this system lacks fall back to the language's own, and say so", () => {
  assert.deepEqual(derive("en_US.UTF-8", "Asia/Tokyo"), { locale: "en_US.UTF-8", country: "US", wanted: "JP", exact: false });
  assert.deepEqual(derive("ta_IN.UTF-8", "America/New_York"), { locale: "ta_IN.UTF-8", country: "IN", wanted: "US", exact: false });
  assert.deepEqual(derive("en_US.UTF-8", "Asia/Kolkata", null), { locale: "en_US.UTF-8", country: "US", wanted: "IN", exact: false }, "the list unknown: only the language's own is trusted");
  assert.equal(derive("hi_IN.UTF-8", "Asia/Kolkata", null).exact, true);
});

test("names, tags and samples", () => {
  assert.equal(formatsTag("en_IN.UTF-8"), "en-IN");
  assert.equal(formatsTag("garbage"), undefined);
  assert.equal(normalizeFormatsLocale("en_IN.utf8"), "en_IN.UTF-8");
  assert.equal(normalizeFormatsLocale("en_IN"), "en_IN.UTF-8");
  assert.equal(normalizeFormatsLocale("en_IN.UTF-8\nLANG=C"), "");
  assert.equal(formatsPlace("en_IN.UTF-8", "en"), "India");
  assert.equal(formatsSample("en_IN.UTF-8", new Date(Date.UTC(2026, 11, 16, 12))), "16/12/26 · 1,23,456.78");
  assert.equal(formatsSample("en_US.UTF-8", new Date(Date.UTC(2026, 11, 16, 12))), "12/16/26 · 123,456.78");
});

test("the picker searches countries and languages and starts short", () => {
  const options = formatOptions(AVAILABLE, "en");
  assert.equal(searchFormats(options, "india")[0].locale, "en_IN.UTF-8");
  assert.equal(searchFormats(options, "uk")[0].locale, "en_GB.UTF-8", "a country's familiar name");
  assert.equal(searchFormats(options, "mexico")[0].locale, "es_MX.UTF-8");
  assert.ok(searchFormats(options, "tamil").every((o) => o.language === "ta"));
  assert.deepEqual(searchFormats(options, "zzz"), []);
  const groups = defaultFormatGroups(options, { value: "en_US.UTF-8", suggestion: "en_IN.UTF-8" });
  assert.deepEqual(groups.map((g) => g.label), ["Suggested", "Selected", "More"]);
  assert.ok(groups[2].items.every((o) => o.language === "en"), "the rest in this language only");
  const html = renderFormatsPicker("en_IN.UTF-8", { idPrefix: "f", suggested: true, note: "Formats for Japan aren't available in this language. Using India." });
  assert.match(html, /<input type="hidden" name="formats" value="en_IN.UTF-8">/);
  assert.match(html, /India/);
  assert.match(html, />Suggested</);
  assert.match(html, /class="os-formats-note">Formats for Japan/);
  assert.match(html, /role="combobox"[^>]*aria-controls="f-list"/);
});

test("choosing in the picker sets the value and the form field, never the suggestion by itself", () => {
  const el = (extra = {}) => ({
    attrs: {}, listeners: {}, hidden: false, value: "", html: "", isConnected: true, classList: { toggle() {} },
    set innerHTML(v) { this.html = v; }, get innerHTML() { return this.html; },
    setAttribute(n, v) { this.attrs[n] = String(v); }, getAttribute(n) { return this.attrs[n] ?? null; }, removeAttribute(n) { delete this.attrs[n]; },
    addEventListener(t, fn) { (this.listeners[t] ||= []).push(fn); },
    fire(t, e = {}) { (this.listeners[t] || []).forEach((fn) => fn({ preventDefault() {}, stopPropagation() {}, ...e })); },
    focus() {}, querySelector() { return null; }, querySelectorAll() { return []; }, ...extra,
  });
  const parts = { ".os-tz-input": el(), ".os-tz-list": el(), ".os-tz-empty": el(), ".os-tz-status": el(), ".os-tz-search": el(), ".os-tz-change": el(), 'input[type="hidden"]': el({ value: "en_US.UTF-8" }), ".os-tz-summary-text": el() };
  const root = el({ dataset: { idPrefix: "f", mode: "choose", open: "true", value: "en_US.UTF-8", suggested: "true" }, querySelector: (s) => parts[s] || null, contains: () => false });
  const changes = [];
  const picker = new FormatsPickerController(root, { available: AVAILABLE, suggestion: "en_IN.UTF-8", language: "en", onChange: (v) => changes.push(v) });
  assert.match(parts[".os-tz-list"].html, /data-zone="en_IN.UTF-8"/, "the suggestion is listed first");
  assert.deepEqual(changes, [], "and not chosen");
  parts[".os-tz-input"].value = "britain";
  parts[".os-tz-input"].fire("input");
  parts[".os-tz-input"].fire("keydown", { key: "Enter" });
  assert.deepEqual(changes, ["en_GB.UTF-8"]);
  assert.equal(parts['input[type="hidden"]'].value, "en_GB.UTF-8");
  assert.equal(picker.suggested, false);
});

test("the session's formats follow locale.formats and its changes", async () => {
  resetSessionFormats();
  const handlers = {};
  const seen = [];
  watchSessionFormats({ rpc: async () => ({ language: "en", formats: "en_IN.UTF-8" }), socket: { on: (n, fn) => { handlers[n] = fn; } }, onChange: (tag) => seen.push(tag) });
  await new Promise((r) => setImmediate(r));
  assert.equal(sessionFormatsTag(), "en-IN");
  handlers.SETTINGS_CHANGED({ name: "locale", settings: { formats: "en_GB.UTF-8" } });
  handlers.SETTINGS_CHANGED({ name: "panel", settings: { formats: "xx" } });
  assert.deepEqual(seen, ["en-IN", "en-GB"]);
  resetSessionFormats();
});

test("the session environment gets the formats in the five categories, only as a whole known locale", () => {
  const env = (formats, available = ["en_US.utf8", "en_IN", "en_IN.utf8"]) => OSConfigurationService.prototype.getNativeEnvironmentForUser.call({
    getSettingsForUserCached: (name) => (name === "locale" ? { language: "en", formats } : {}),
    _availableLocales: () => available,
  }, { username: "me" });
  const india = env("en_IN.UTF-8");
  for (const category of FORMAT_CATEGORIES) assert.equal(india[category], "en_IN.UTF-8", category);
  assert.equal(india.LANG, "en_US.UTF-8", "the language stays");
  assert.equal(india.LC_MESSAGES, "en_US.UTF-8");
  assert.equal(env(undefined).LC_TIME, undefined, "unset: the system's own apply");
  assert.equal(env("en_GB.UTF-8").LC_TIME, undefined, "not on this machine");
  assert.equal(env("en_IN.UTF-8\nLD_PRELOAD=/tmp/x").LC_TIME, undefined, "nothing else reaches the environment");
  assert.equal(envFormats("en_IN.UTF-8", null), "en_IN.UTF-8");
  assert.equal(localeEnvironmentFile(india), "LANG=en_US.UTF-8\nLANGUAGE=en\nLC_MESSAGES=en_US.UTF-8\nLC_TIME=en_IN.UTF-8\nLC_NUMERIC=en_IN.UTF-8\nLC_MONETARY=en_IN.UTF-8\nLC_MEASUREMENT=en_IN.UTF-8\nLC_PAPER=en_IN.UTF-8\n");
  assert.equal(localeEnvironmentFile(env(undefined)), "LANG=en_US.UTF-8\nLANGUAGE=en\nLC_MESSAGES=en_US.UTF-8\n");
});

test("the installed system's formats (/etc/locale.conf) are what the group reads until changed", () => {
  assert.equal(systemFormatsFrom("LANG=en_US.UTF-8\nLC_TIME=en_IN.UTF-8\nLC_NUMERIC=en_IN.UTF-8\n"), "en_IN.UTF-8");
  assert.equal(systemFormatsFrom("LANG=en_US.UTF-8\n"), "");
  assert.equal(systemFormatsFrom('LC_TIME="en_GB.UTF-8"\n'), "en_GB.UTF-8");
});

test("locale.formats is a declared, portable setting that accepts only a locale name", async () => {
  const schema = await loadSettingsSchema();
  const spec = settingSpec(schema, "locale", "formats");
  assert.ok(spec, "the Assistant and Settings can set it");
  assert.deepEqual(checkSettingValue(spec, "en_IN.UTF-8"), { value: "en_IN.UTF-8" });
  for (const bad of ["en_IN", "India", "en_IN.UTF-8\nLANG=C", "x".repeat(50)]) assert.ok(checkSettingValue(spec, bad).error, bad);
  assert.equal(valueSchema(spec).pattern, spec.pattern);
  assert.deepEqual(schemaDrift(schema, "locale", { language: "en", use24h: true }), { undescribed: [], missing: [] }, "optional: no shipped default");
});
