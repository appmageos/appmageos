// The installer's time zone: the shared picker with the installer's ids, and a
// guess shown as "Suggested" until the person picks one: the live system's zone when it is not UTC,
// else the country of the chosen language or keyboard. No network lookup.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { renderTimezonePicker, suggestInstallerTimezone } from "../src/client/components/TimezonePicker.js";
import { resetTimezoneTable } from "@appmage/app-sdk/timezone-picker";

// The zone table is shared by every file in one bun run: leave none behind.
after(() => resetTimezoneTable(null));

const ROWS = [
  { zone: "Asia/Kolkata", countryCodes: ["IN"], city: "Kolkata" },
  { zone: "Europe/Madrid", countryCodes: ["ES"], city: "Madrid" },
  { zone: "America/New_York", countryCodes: ["US"], city: "New York" },
  { zone: "Europe/Paris", countryCodes: ["FR"], city: "Paris" },
];
const appWith = (profile, extra = {}) => ({ profile: { language: "en_US.UTF-8", keyboard: "us", timezone: "UTC", ...profile }, ...extra });

test("the time zone row keeps its ids: search field, form value and summary; Change opens the search in place", () => {
  resetTimezoneTable(ROWS);
  const html = renderTimezonePicker("Asia/Kolkata", { suggested: true });
  assert.match(html, /id="installer-timezone-filter"/);
  assert.match(html, /name="timezone" value="Asia\/Kolkata"/);
  assert.match(html, /installer-timezone-current/);
  assert.match(html, /installer-region-picker/);
  assert.match(html, /os-tz--popup/);
  assert.match(html, /India — Kolkata/);
  assert.match(html, /class="os-tz-search" hidden/, "one field of the page: the search opens from it");
  assert.match(html, /class="os-tz-change os-tz-select" id="installer-timezone-change"/);
  assert.match(html, /data-suggested="true"/, "listed first under Suggested; the page marks it beside the label");
});

test("before the person chooses: the system's own zone is taken; language or keyboard alone preselect nothing and only rank the list", () => {
  resetTimezoneTable(ROWS);
  const india = appWith({ language: "hi_IN.UTF-8", keyboard: "in", timezone: "" });
  suggestInstallerTimezone(india, "UTC");
  assert.equal(india.profile.timezone, "", "no time zone from the language");
  assert.equal(india.timezoneSuggested, false, "and nothing marked Suggested");
  assert.equal(india.timezoneHint, "Asia/Kolkata", "it goes first in the picker's list");

  const keyboardOnly = appWith({ keyboard: "in", timezone: "" });
  suggestInstallerTimezone(keyboardOnly, "Etc/UTC");
  assert.equal(keyboardOnly.profile.timezone, "", "nor from the keyboard");
  assert.equal(keyboardOnly.timezoneHint, "Asia/Kolkata");

  const set = appWith({ language: "hi_IN.UTF-8" });
  suggestInstallerTimezone(set, "Europe/Paris");
  assert.equal(set.profile.timezone, "Europe/Paris", "the live system's own zone wins");
  assert.equal(set.timezoneSuggested, false, "and is not marked as a guess");
});

test("changing the language moves an unchosen guess; a zone the person picked is never overwritten", () => {
  resetTimezoneTable(ROWS);
  const app = appWith({ language: "hi_IN.UTF-8" });
  suggestInstallerTimezone(app, "UTC");
  app.profile.language = "es_ES.UTF-8";
  suggestInstallerTimezone(app);
  assert.equal(app.profile.timezone, "", "still nothing preselected");
  assert.equal(app.timezoneHint, "Europe/Madrid", "the list's first suggestion moves with the language");
  app.profile.timezone = "Asia/Kolkata"; app.timezoneChosen = true; app.timezoneSuggested = false;
  assert.equal(suggestInstallerTimezone(app, "Europe/Paris"), false);
  assert.equal(app.profile.timezone, "Asia/Kolkata");
});

test("without a loaded table the guess loads it once through SystemRpc.listTimezones", async () => {
  resetTimezoneTable(null);
  const calls = [];
  const app = appWith({ language: "es_ES.UTF-8" }, { rpc: async method => { calls.push(method); return ROWS; } });
  await suggestInstallerTimezone(app, "UTC");
  assert.equal(app.timezoneHint, "Europe/Madrid");
  assert.deepEqual(calls, ["SystemRpc.listTimezones"]);
  resetTimezoneTable(null);
  const offline = appWith({ language: "es_ES.UTF-8" }, { rpc: async () => { throw Object.assign(new Error("no"), { code: "UNAVAILABLE" }); } });
  await suggestInstallerTimezone(offline, "UTC");
  assert.equal(offline.timezoneHint, "Europe/Madrid", "the main-zone table still answers without the zone list");
});

test("the time zone row names the place and says when it is a guess", () => {
  resetTimezoneTable(ROWS);
  const row = renderTimezonePicker("Asia/Kolkata", { suggested: true });
  assert.match(row, /India — Kolkata/);
  assert.doesNotMatch(row, /Suggested|>Change</, "the field holds the value only");
  assert.doesNotMatch(renderTimezonePicker("Asia/Kolkata"), /data-suggested="true"/);
});
