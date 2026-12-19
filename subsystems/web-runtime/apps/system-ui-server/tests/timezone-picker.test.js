// The one time zone picker (OsTimezonePicker; installer and Settings › Date & Time; owner
// 2026-12-16 "timezone selector is a bit irritating"): search by city, country or familiar alias,
// local time and UTC offset, a no-network suggestion, and keyboard combobox behaviour.
import test from "node:test";
import assert from "node:assert/strict";
import { parseZoneTab, readTimezoneTable, resetTimezoneTable as resetServerTable, zoneCity } from "../src/server/helpers/timezone-table.js";
import {
  buildTimezoneIndex, searchTimezones, placeLabel, entryFor, formatUtcOffset, offsetMinutes, suggestTimezone,
  localeRegion, keyboardRegion, canonicalZone, defaultGroups, countryZonesByOffset, renderTimezonePicker,
  TimezonePickerController, resetTimezoneTable, timezonePlace,
} from "../src/client/components/OsTimezonePicker.js";

// A slice of the real zone.tab (tab separated: code, coordinates, zone, comment).
const ZONE_TAB = [
  "# tzdb timezone descriptions",
  "AU\t-3133+15905\tAustralia/Lord_Howe\tLord Howe Island",
  "AU\t-3352+15113\tAustralia/Sydney\tNew South Wales (most areas)",
  "AU\t-3157+11551\tAustralia/Perth\tWestern Australia (most areas)",
  "BR\t-2332-04637\tAmerica/Sao_Paulo\tBrazil (southeast: GO, DF, MG, ES, RJ, SP, PR, SC, RS)",
  "DE\t+5230+01322\tEurope/Berlin\tmost of Germany",
  "GB\t+513030-0000731\tEurope/London",
  "IN\t+2232+08822\tAsia/Kolkata",
  "LK\t+0656+07951\tAsia/Colombo",
  "NO\t+5955+01045\tEurope/Oslo",
  "SG\t+0117+10351\tAsia/Singapore",
  "US\t+404251-0740023\tAmerica/New_York\tEastern (most areas)",
  "US\t+415100-0873900\tAmerica/Chicago\tCentral (most areas)",
  "US\t+394421-1045903\tAmerica/Denver\tMountain (most areas)",
  "US\t+340308-1181434\tAmerica/Los_Angeles\tPacific",
  "US\t+471551-1014640\tAmerica/North_Dakota/New_Salem\tCentral - ND (Morton rural)",
  "US\t+211825-1575130\tPacific/Honolulu\tHawaii",
].join("\n");
const ROWS = parseZoneTab(ZONE_TAB);
const INDEX = buildTimezoneIndex(ROWS, { locale: "en" });
const zones = (query) => searchTimezones(INDEX, query).map(match => match.entry.zone);

test("zone.tab parses into zone, countries and principal city; comments and blank lines are skipped", () => {
  assert.equal(ROWS.length, 16);
  assert.deepEqual(ROWS.find(row => row.zone === "Asia/Kolkata"), { zone: "Asia/Kolkata", countryCodes: ["IN"], city: "Kolkata", comment: "" });
  assert.equal(zoneCity("America/Argentina/Buenos_Aires"), "Buenos Aires");
  // zone1970.tab lists several countries on one row.
  assert.deepEqual(parseZoneTab("NO,SJ\t+5230+01322\tEurope/Berlin\tmost of Germany")[0].countryCodes, ["NO", "SJ"]);
});

test("the server table falls back to zone1970.tab, then to UTC alone, and always holds UTC", async () => {
  resetServerTable();
  const rows = await readTimezoneTable(["/nonexistent/zone.tab", "/nonexistent/zone1970.tab"]);
  assert.deepEqual(rows.map(row => row.zone), ["UTC"]);
});

test("a city finds its zone, best match first", () => {
  assert.equal(zones("london")[0], "Europe/London");
  assert.equal(zones("Sydney")[0], "Australia/Sydney");
  assert.equal(zones("new york")[0], "America/New_York");
  assert.equal(zones("kolk")[0], "Asia/Kolkata", "a prefix is enough");
  assert.equal(zones("sao paulo")[0], "America/Sao_Paulo");
  assert.equal(zones("São Paulo")[0], "America/Sao_Paulo", "accents do not matter");
  // A country's main zone comes before a small zone with the same start.
  assert.deepEqual(zones("new").slice(0, 2), ["America/New_York", "America/North_Dakota/New_Salem"]);
});

test("familiar cities that are not zone names resolve through the alias table", () => {
  for (const [query, zone] of [["Bangalore", "Asia/Kolkata"], ["bengaluru", "Asia/Kolkata"], ["Mumbai", "Asia/Kolkata"],
    ["San Francisco", "America/Los_Angeles"], ["Seattle", "America/Los_Angeles"], ["Munich", "Europe/Berlin"], ["IST", "Asia/Kolkata"]]) {
    assert.equal(zones(query)[0], zone, query);
  }
  assert.equal(searchTimezones(INDEX, "bangal")[0].alias, "Bangalore", "the alias is shown with the result");
});

test("a country finds all its zones, its main zone first; an exact country beats a city prefix", () => {
  const us = zones("united states");
  assert.equal(us[0], "America/New_York");
  assert.deepEqual([...us].sort(), ["America/Chicago", "America/Denver", "America/Los_Angeles", "America/New_York", "America/North_Dakota/New_Salem", "Pacific/Honolulu"]);
  assert.equal(zones("usa")[0], "America/New_York", "country aliases");
  assert.equal(zones("uk")[0], "Europe/London");
  assert.equal(zones("india")[0], "Asia/Kolkata");
  assert.equal(zones("norway")[0], "Europe/Oslo", "zone.tab gives each country its own zone");
  assert.deepEqual(zones("zzzz"), []);
  assert.deepEqual(zones(""), [], "nothing typed, nothing listed");
});

test("an offset query lists the zones at that offset", () => {
  const found = zones("+5:30");
  assert.ok(found.includes("Asia/Kolkata") && found.includes("Asia/Colombo"));
  assert.ok(!found.includes("Europe/London"));
});

test("country names follow the UI language and English still matches", () => {
  const es = buildTimezoneIndex(ROWS, { locale: "es" });
  assert.equal(placeLabel(entryFor(es, "Europe/Berlin")), "Alemania — Berlin");
  assert.equal(searchTimezones(es, "alemania")[0].entry.zone, "Europe/Berlin");
  assert.equal(searchTimezones(es, "germany")[0].entry.zone, "Europe/Berlin");
});

test("place labels: country and city, one name when they are the same, the city alone without a table", () => {
  assert.equal(placeLabel(entryFor(INDEX, "Asia/Kolkata")), "India — Kolkata");
  assert.equal(placeLabel(entryFor(INDEX, "Asia/Singapore")), "Singapore");
  assert.equal(placeLabel(entryFor(INDEX, "UTC")), "UTC");
  assert.equal(placeLabel(entryFor(buildTimezoneIndex([], { locale: "en", zones: ["Asia/Kolkata"] }), "Asia/Kolkata")), "Kolkata");
  assert.equal(placeLabel(entryFor(INDEX, "Asia/Calcutta")), "India — Kolkata", "legacy names map to the tz database's");
});

test("UTC offsets read UTC+5:30, UTC-8, UTC+5:45, UTC, and follow daylight saving", () => {
  const winter = new Date(Date.UTC(2026, 0, 15, 12)), summer = new Date(Date.UTC(2026, 6, 15, 12));
  assert.equal(formatUtcOffset("Asia/Kolkata", winter), "UTC+5:30");
  assert.equal(formatUtcOffset("America/Los_Angeles", winter), "UTC-8");
  assert.equal(formatUtcOffset("America/Los_Angeles", summer), "UTC-7");
  assert.equal(formatUtcOffset("Asia/Kathmandu", winter), "UTC+5:45");
  assert.equal(formatUtcOffset("UTC", winter), "UTC");
  assert.equal(formatUtcOffset("Europe/London", summer), "UTC+1");
  assert.equal(offsetMinutes("Asia/Kolkata", winter), 330);
});

test("the suggestion: the system zone unless UTC, else where the computer is, else the language's country, else the keyboard's", () => {
  assert.deepEqual(suggestTimezone({ current: "Europe/Paris", locale: "en_IN.UTF-8", rows: ROWS }), { zone: "Europe/Paris", source: "system" });
  assert.deepEqual(suggestTimezone({ current: "UTC", locale: "en_IN.UTF-8", keyboard: "us", rows: ROWS }), { zone: "Asia/Kolkata", source: "locale" });
  assert.deepEqual(suggestTimezone({ current: "Etc/UTC", locale: "hi_IN.UTF-8", rows: ROWS }), { zone: "Asia/Kolkata", source: "locale" });
  assert.deepEqual(suggestTimezone({ current: "UTC", locale: "en_US.UTF-8", keyboard: "in", rows: ROWS }), { zone: "Asia/Kolkata", source: "keyboard" }, "default English with an Indian keyboard");
  assert.deepEqual(suggestTimezone({ current: "UTC", locale: "en_US.UTF-8", keyboard: "us", rows: ROWS }), { zone: "America/New_York", source: "locale" });
  assert.deepEqual(suggestTimezone({ locale: "en_AU.UTF-8", rows: ROWS }), { zone: "Australia/Sydney", source: "locale" }, "a country's main zone, not its first row");
  assert.deepEqual(suggestTimezone({ locale: "en_GB.UTF-8", rows: ROWS }), { zone: "Europe/London", source: "locale" });
  assert.deepEqual(suggestTimezone({ current: "UTC", keyboard: "ara" }), { zone: "UTC", source: "none" });
  // Where the computer is (SystemRpc.guessLocation) outranks language and keyboard, never a zone someone set.
  assert.deepEqual(suggestTimezone({ geo: { timezone: "Asia/Tokyo" }, current: "UTC", locale: "en_IN.UTF-8", keyboard: "in", rows: ROWS }), { zone: "Asia/Tokyo", source: "geo" });
  assert.deepEqual(suggestTimezone({ geo: { timezone: "Asia/Tokyo" }, current: "Europe/Paris" }), { zone: "Europe/Paris", source: "system" }, "a zone already set is kept");
  assert.deepEqual(suggestTimezone({ geo: { timezone: "Etc/UTC" }, current: "UTC", locale: "en_IN.UTF-8", rows: ROWS }), { zone: "Asia/Kolkata", source: "locale" }, "a UTC answer says nothing");
  assert.equal(localeRegion("pt-BR"), "BR"); assert.equal(localeRegion("en"), "");
  assert.equal(keyboardRegion("us(intl)"), "US"); assert.equal(keyboardRegion("gb,us"), "GB"); assert.equal(keyboardRegion("latam"), "");
  assert.equal(canonicalZone("Asia/Calcutta"), "Asia/Kolkata");
});

test("nothing typed: only the suggestion, the choice, recent zones and one zone per offset of the country", () => {
  const groups = defaultGroups(INDEX, { value: "America/Chicago", suggestion: "Asia/Kolkata", recent: ["Europe/London", "Asia/Kolkata"] });
  assert.deepEqual(groups.map(group => group.label), ["Suggested", "Selected", "Recently used", "More in {country}".replace("{country}", "United States")]);
  assert.deepEqual(groups[2].items.map(entry => entry.zone), ["Europe/London"], "no zone twice");
  const winter = new Date(Date.UTC(2026, 0, 15, 12));
  assert.deepEqual(countryZonesByOffset(INDEX, "US", { date: winter }).map(entry => entry.zone),
    ["Pacific/Honolulu", "America/Los_Angeles", "America/Denver", "America/Chicago", "America/New_York"], "New Salem shares Chicago's offset");
  const total = groups.reduce((sum, group) => sum + group.items.length, 0);
  assert.ok(total < 12, `a short list, not every zone (${total})`);
});

// A just-big-enough DOM for one picker: the elements the controller looks up, events, attributes.
function fakePicker(html, { onChange } = {}) {
  const attr = name => html.match(new RegExp(`${name}="([^"]*)"`))?.[1];
  const el = (extra = {}) => ({
    attrs: {}, listeners: {}, hidden: false, value: "", html: "", isConnected: true,
    classList: { toggle() {} },
    set innerHTML(value) { this.html = value; }, get innerHTML() { return this.html; },
    setAttribute(name, value) { this.attrs[name] = String(value); }, getAttribute(name) { return this.attrs[name] ?? null; },
    removeAttribute(name) { delete this.attrs[name]; },
    addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); },
    fire(type, event = {}) { const e = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, stopPropagation() {}, ...event }; (this.listeners[type] || []).forEach(fn => fn(e)); return e; },
    focus() { focused = this; }, querySelector() { return null; },
    querySelectorAll(selector) { return selector === "[role=option]" ? [...this.html.matchAll(/role="option" id="([^"]+)"/g)].map(() => el()) : []; },
    ...extra,
  });
  let focused = null;
  const parts = {
    ".os-tz-input": el(), ".os-tz-list": el(), ".os-tz-empty": el(), ".os-tz-status": el(), ".os-tz-search": el({ hidden: attr("data-open") !== "true" }),
    ".os-tz-change": el(), 'input[type="hidden"]': el({ value: attr("data-value") }), ".os-tz-summary-text": el(),
  };
  const root = el({
    dataset: { idPrefix: attr("data-id-prefix"), mode: attr("data-mode"), open: attr("data-open"), value: attr("data-value"), suggested: attr("data-suggested") },
    querySelector: selector => parts[selector] || null, contains: () => false,
  });
  const changes = [];
  const controller = new TimezonePickerController(root, { onChange: zone => { changes.push(zone); onChange?.(zone, parts); } });
  return { root, parts, controller, changes, get focused() { return focused; } };
}

test("the picker renders one line with Change, combobox semantics and the IANA value in a form field", () => {
  resetTimezoneTable(ROWS);
  const html = renderTimezonePicker("Asia/Kolkata", { idPrefix: "tz", suggested: true });
  assert.match(html, /<input type="hidden" name="timezone" value="Asia\/Kolkata">/);
  assert.match(html, /India — Kolkata/);
  assert.match(html, /UTC\+5:30/);
  assert.match(html, /class="os-tz-badge"[^>]*>Suggested</);
  assert.match(html, /id="tz-change"[^>]*>Change</);
  assert.match(html, /role="combobox"[^>]*aria-controls="tz-list"/);
  assert.match(html, /<ul id="tz-list" class="os-tz-list" role="listbox"/);
  assert.match(html, /placeholder="Type a city or country"/);
  assert.doesNotMatch(html, /<select|<option/, "no 400-row list");
  assert.match(html, /class="os-tz-search" hidden/, "search closed until Change");
  assert.doesNotMatch(renderTimezonePicker("UTC", { open: true }), /class="os-tz-search" hidden/);
  assert.equal(timezonePlace("Europe/Oslo", "en"), "Norway — Oslo");
});

test("keyboard: typing lists matches, arrows move the active option, Enter applies it at once", () => {
  resetTimezoneTable(ROWS);
  const picker = fakePicker(renderTimezonePicker("UTC", { idPrefix: "tz" }));
  picker.parts[".os-tz-change"].fire("click");
  assert.equal(picker.parts[".os-tz-search"].hidden, false, "Change opens the search");
  assert.equal(picker.focused, picker.parts[".os-tz-input"], "and focuses it");
  const input = picker.parts[".os-tz-input"];
  input.value = "united states";
  input.fire("input");
  assert.equal(input.attrs["aria-expanded"], "true");
  assert.equal(input.attrs["aria-activedescendant"], "tz-option-0", "the best match is active");
  assert.match(picker.parts[".os-tz-list"].html, /data-zone="America\/New_York"/);
  input.fire("keydown", { key: "ArrowDown" });
  assert.equal(input.attrs["aria-activedescendant"], "tz-option-1");
  input.fire("keydown", { key: "ArrowUp" });
  input.fire("keydown", { key: "ArrowUp" });
  assert.equal(input.attrs["aria-activedescendant"], `tz-option-${picker.controller.items.length - 1}`, "wraps around");
  input.value = "bangalore";
  input.fire("input");
  const enter = input.fire("keydown", { key: "Enter" });
  assert.deepEqual(picker.changes, ["Asia/Kolkata"]);
  assert.equal(picker.parts['input[type="hidden"]'].value, "Asia/Kolkata", "the form field holds the IANA name");
  assert.equal(enter.defaultPrevented, false, "a surrounding form (the installer's Done) still submits");
  assert.match(picker.parts[".os-tz-summary-text"].html, /India — Kolkata/);
  assert.equal(picker.parts[".os-tz-search"].hidden, true, "closed again after choosing");
  assert.equal(picker.focused, picker.parts[".os-tz-change"], "focus back on Change");
});

test("Escape clears what was typed, then closes; an open-only picker stays open", () => {
  resetTimezoneTable(ROWS);
  const picker = fakePicker(renderTimezonePicker("Europe/London", { idPrefix: "tz" }));
  picker.parts[".os-tz-change"].fire("click");
  const input = picker.parts[".os-tz-input"];
  assert.match(picker.parts[".os-tz-list"].html, /Selected/, "nothing typed: the short default groups");
  assert.doesNotMatch(picker.parts[".os-tz-list"].html, /America\/Denver/);
  input.value = "syd"; input.fire("input");
  assert.equal(input.fire("keydown", { key: "Escape" }).defaultPrevented, true);
  assert.equal(input.value, "");
  assert.equal(picker.parts[".os-tz-search"].hidden, false);
  input.fire("keydown", { key: "Escape" });
  assert.equal(picker.parts[".os-tz-search"].hidden, true);
  assert.deepEqual(picker.changes, [], "nothing chosen");

  const open = fakePicker(renderTimezonePicker("Europe/London", { idPrefix: "tz", open: true }));
  open.parts[".os-tz-input"].fire("keydown", { key: "Escape" });
  assert.equal(open.parts[".os-tz-search"].hidden, false);
});

test("a click on an option chooses it; add mode reports each pick and keeps no value", () => {
  resetTimezoneTable(ROWS);
  const picker = fakePicker(renderTimezonePicker("UTC", { idPrefix: "tz", open: true }));
  picker.parts[".os-tz-list"].fire("click", { target: { closest: () => ({ dataset: { zone: "Europe/Oslo" } }) } });
  assert.deepEqual(picker.changes, ["Europe/Oslo"]);
  const addHtml = renderTimezonePicker("UTC", { idPrefix: "wc", mode: "add" });
  assert.doesNotMatch(addHtml, /type="hidden"|os-tz-change/, "no value and no Change in add mode");
  const add = fakePicker(addHtml);
  const input = add.parts[".os-tz-input"];
  input.value = "london"; input.fire("input");
  input.fire("keydown", { key: "Enter" });
  assert.deepEqual(add.changes, ["Europe/London"]);
  assert.equal(input.value, "", "ready for the next clock");
  assert.equal(add.parts[".os-tz-list"].hidden, true);
});
