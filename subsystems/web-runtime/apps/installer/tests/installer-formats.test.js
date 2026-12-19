// The installer's regional formats and location guess: formats follow the
// country of the chosen time zone in the chosen language ("Formats: India" for English in
// Asia/Kolkata) until the person picks them; where the computer is (SystemRpc.guessLocation,
// Ubuntu's lookup, asked by the server only while online) outranks language and keyboard for the
// zone, never a zone the person picked.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { suggestInstallerTimezone, loadInstallerGeo } from "../src/client/components/TimezonePicker.js";
import { suggestInstallerFormats, formatsNote, renderInstallerFormatsPicker, formatsSuggested } from "../src/client/components/FormatsPicker.js";
import { resetTimezoneTable } from "@appmage/app-sdk/timezone-picker";

const ROWS = [
  { zone: "Asia/Kolkata", countryCodes: ["IN"], city: "Kolkata" },
  { zone: "Europe/London", countryCodes: ["GB"], city: "London" },
  { zone: "America/Mexico_City", countryCodes: ["MX"], city: "Mexico City" },
  { zone: "America/New_York", countryCodes: ["US"], city: "New York" },
  { zone: "Asia/Tokyo", countryCodes: ["JP"], city: "Tokyo" },
];
const LOCALES = ["en_GB.UTF-8", "en_IN.UTF-8", "en_US.UTF-8", "es_ES.UTF-8", "es_MX.UTF-8", "hi_IN.UTF-8", "ta_IN.UTF-8"];
const appWith = (profile = {}, extra = {}) => ({
  profile: { language: "en_US.UTF-8", keyboard: "us", timezone: "UTC", formats: "en_US.UTF-8", ...profile },
  formatLocales: LOCALES, ...extra,
});

test("formats follow the zone's country in the chosen language", () => {
  resetTimezoneTable(ROWS);
  const app = appWith({ timezone: "Asia/Kolkata" });
  assert.equal(suggestInstallerFormats(app), true);
  assert.equal(app.profile.formats, "en_IN.UTF-8");
  app.profile.timezone = "Europe/London"; suggestInstallerFormats(app);
  assert.equal(app.profile.formats, "en_GB.UTF-8");
  app.profile.language = "es_ES.UTF-8"; app.profile.timezone = "America/Mexico_City"; suggestInstallerFormats(app);
  assert.equal(app.profile.formats, "es_MX.UTF-8");
});

test("with no time zone yet, formats are the language's own and not Suggested; a chosen zone moves them", () => {
  resetTimezoneTable(ROWS);
  const app = appWith({ language: "hi_IN.UTF-8", keyboard: "in", timezone: "" });
  suggestInstallerTimezone(app, "UTC");
  assert.equal(app.profile.timezone, "");
  assert.equal(app.profile.formats, "hi_IN.UTF-8");
  const english = appWith({ keyboard: "in", timezone: "" });
  suggestInstallerTimezone(english, "UTC");
  assert.equal(english.profile.formats, "en_US.UTF-8", "English (United States): the language's own, not a guess from the keyboard");
  assert.equal(formatsSuggested(english), false, "not marked Suggested");
  english.profile.timezone = "Asia/Kolkata"; english.timezoneChosen = true;
  suggestInstallerTimezone(english);
  assert.equal(english.profile.formats, "en_IN.UTF-8", "once a zone is chosen they follow its country");
  assert.equal(formatsSuggested(english), true);
});

test("formats the person picked are never changed for them", () => {
  resetTimezoneTable(ROWS);
  const app = appWith({ timezone: "Asia/Kolkata", formats: "en_GB.UTF-8" }, { formatsChosen: true });
  assert.equal(suggestInstallerFormats(app), false);
  app.profile.language = "es_ES.UTF-8"; app.profile.timezone = "America/Mexico_City";
  suggestInstallerTimezone(app);
  assert.equal(app.profile.formats, "en_GB.UTF-8");
});

test("a country without formats in this language uses the language's own and says so", () => {
  resetTimezoneTable(ROWS);
  const app = appWith({ timezone: "Asia/Tokyo" });
  suggestInstallerFormats(app);
  assert.equal(app.profile.formats, "en_US.UTF-8");
  assert.equal(app.formatsFallback, "JP");
  assert.match(formatsNote(app), /Formats for Japan aren't available in this language\. Using United States\./);
  assert.match(renderInstallerFormatsPicker(app), /os-formats-note/);
  app.profile.timezone = "Asia/Kolkata"; suggestInstallerFormats(app);
  assert.equal(formatsNote(app), "");
});

test("where the computer is outranks language and keyboard, and moves unchosen formats", async () => {
  resetTimezoneTable(ROWS);
  const calls = [];
  const app = appWith({ language: "es_ES.UTF-8", keyboard: "es" }, { rpc: async (method) => { calls.push(method); return { timezone: "America/Mexico_City", countryCode: "MX" }; } });
  suggestInstallerTimezone(app, "UTC");
  assert.equal(app.profile.timezone, "", "before the answer: nothing preselected from the language");
  assert.equal(await loadInstallerGeo(app), true);
  assert.deepEqual(calls, ["SystemRpc.guessLocation"]);
  assert.equal(app.profile.timezone, "America/Mexico_City");
  assert.equal(app.timezoneSuggestedFrom, "geo");
  assert.equal(app.profile.formats, "es_MX.UTF-8");
  assert.equal(await loadInstallerGeo(app), false, "asked once");
  assert.deepEqual(calls, ["SystemRpc.guessLocation"]);
});

test("the guess never replaces a zone the person picked, and offline nothing changes", async () => {
  resetTimezoneTable(ROWS);
  const picked = appWith({ timezone: "Europe/London" }, { timezoneChosen: true, rpc: async () => ({ timezone: "Asia/Kolkata", countryCode: "IN" }) });
  await loadInstallerGeo(picked);
  assert.equal(picked.profile.timezone, "Europe/London");
  assert.equal(picked.profile.formats, "en_GB.UTF-8", "formats follow the picked zone");
  const offline = appWith({}, { rpc: async () => null });
  suggestInstallerTimezone(offline, "UTC");
  assert.equal(await loadInstallerGeo(offline), false);
  assert.ok(!offline.geo, "asked again when the network comes back");
  const failing = appWith({}, { rpc: async () => { throw Object.assign(new Error("x"), { code: "TIMEOUT" }); } });
  assert.equal(await loadInstallerGeo(failing), false);
});

test("the formats row of Language, region and time shows the place with Change, the search closed", () => {
  resetTimezoneTable(ROWS);
  const html = renderInstallerFormatsPicker(appWith({ timezone: "Asia/Kolkata", formats: "en_IN.UTF-8" }));
  assert.match(html, /India/);
  assert.match(html, /id="installer-formats-change"/);
  assert.match(html, /class="os-tz-search" hidden/);
  assert.match(html, /installer-region-picker/);
});

test("the install sends the formats; the daemon checks them", async () => {
  const app = await readFile(new URL("../src/client/components/OsInstallerApp.js", import.meta.url), "utf8");
  assert.match(app, /formats: this\.profile\.formats\n\s*\}\);[\s\S]*this\.profile = \{ \.\.\.base\(\), password \};/u, "the account step's profile carries the formats");
  assert.match(app, /const value = this\.profile\.formats;\n\s*return this\.queueLocaleWrite\("formats", \(\) => this\.rpc\("OSConfigurationRpc\.setSetting", \{ group: "locale", key: "formats", value \}\)\)/u, "a picked choice applies to the live session at once");
  const rpc = await readFile(new URL("../src/server/rpc/InstallerRpc.js", import.meta.url), "utf8");
  assert.equal((rpc.match(/formats: z\.string\(\)\.regex\(/gu) || []).length, 4, "every plan's profile schema keeps it (zod strips unknown keys)");
});
