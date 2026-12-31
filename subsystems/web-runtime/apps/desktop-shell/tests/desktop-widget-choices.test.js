// What the desktop's widgets show is what the person chose, and what they can't show is said
// (desktop-canvas-widgets-and-drag-transfer.md, "What widgets show", W1-W8).
import test from "node:test";
import assert from "node:assert/strict";
import { clockWeatherPlace } from "../src/client/DesktopWidgetModel.js";
import { WeatherPlaceField } from "../src/client/components/widgets/WeatherPlaceField.js";
import { createCanvasFixture } from "./helpers/desktop-canvas-fixture.js";

const t = (text, values = {}) => Object.entries(values).reduce((out, [key, value]) => out.replace(`{${key}}`, value), text);
const LISBON = { name: "Lisbon", region: "Lisbon", country: "Portugal", latitude: 38.72, longitude: -9.13 };
const NOW = { ok: true, current: { temperature_2m: 21, apparent_temperature: 20, wind_speed_10m: 5 } };

function canvas(widget, answers, zone = "Europe/Lisbon") {
  const owner = createCanvasFixture({ t, localeSettings: { timezone: zone, use24h: true } });
  Object.defineProperty(owner, "log", { value: { warn() {}, info() {} } });
  const body = { dataset: {}, innerHTML: "", querySelector: () => null }, calls = [];
  owner.layout = { widgets: [widget] };
  owner.currentWorkspaceKey = "0,0"; owner.isOnCurrentWorkspace = () => true;
  owner.element = { querySelector: () => body, querySelectorAll: () => [], appendChild(node) { this.added = node; } };
  owner.el = (tag, name) => ({ tag, name, dataset: {}, setAttribute() {} });
  owner.renderClockWidget = (_body, item) => { body.innerHTML = owner.weatherSummaryMarkup(item); };
  owner.rerender = async () => {};
  owner.rpc = async (method, params) => {
    calls.push([method, params]);
    const answer = answers[method];
    if (!answer) throw new Error(`unexpected ${method}`);
    return typeof answer === "function" ? answer(params) : answer;
  };
  return { owner, body, calls };
}

test("W1 a clock without a chosen place shows the weather of its time zone's city, and the old starter place is nobody's choice", async () => {
  const old = { latitude: 12.9716, longitude: 77.5946, location: "Bengaluru" };
  assert.equal(clockWeatherPlace(old, "Europe/Lisbon"), null);
  assert.deepEqual(clockWeatherPlace(old, "Asia/Kolkata"), old);
  const clock = { id: "c", type: "clock", showWeather: true };
  const { owner, body, calls } = canvas(clock, { "WeatherRpc.findPlaces": { ok: true, places: [LISBON] }, "WeatherRpc.current": NOW });
  await owner.refreshRemoteWidgets();
  await owner.refreshRemoteWidgets();
  assert.deepEqual(calls.map(([method]) => method), ["WeatherRpc.findPlaces", "WeatherRpc.current", "WeatherRpc.current"], "the city is looked up once");
  assert.equal(calls[0][1].timeZone, "Europe/Lisbon");
  assert.deepEqual(calls[1][1], { latitude: 38.72, longitude: -9.13 });
  assert.match(body.innerHTML, /21°.*Lisbon/u);
  assert.equal(clock.latitude, undefined, "looked up, not chosen: it follows the time zone");
  assert.deepEqual(owner.normalizeLayout({ widgets: [{ ...clock, ...old }] }).widgets[0].location, "");
});

test("W1 a time zone without a city asks for a place; W3 a failed answer is said and not \"Updating\" for ever", async () => {
  const nowhere = canvas({ id: "c", type: "clock", showWeather: true }, { "WeatherRpc.findPlaces": { ok: true, places: [] } }, "UTC");
  await nowhere.owner.refreshRemoteWidgets();
  assert.match(nowhere.body.innerHTML, /Choose a place in the widget&#39;s settings/u);
  let current = async () => ({ ok: false, code: "WEATHER_UNAVAILABLE" });
  const chosen = canvas({ id: "c", type: "clock", showWeather: true, latitude: 1, longitude: 2, location: "Here" }, { "WeatherRpc.current": () => current() });
  await chosen.owner.refreshRemoteWidgets();
  assert.match(chosen.body.innerHTML, /The weather can&#39;t be read right now/u);
  current = async () => { throw new Error("deadline"); };
  await chosen.owner.refreshRemoteWidgets();
  assert.match(chosen.body.innerHTML, /The weather can&#39;t be read right now/u);
  current = async () => NOW;
  await chosen.owner.refreshRemoteWidgets();
  assert.match(chosen.body.innerHTML, /21°/u);
  current = async () => ({ ok: false });
  await chosen.owner.refreshRemoteWidgets();
  assert.match(chosen.body.innerHTML, /21°/u, "the last forecast stays");
});

test("W2 a place's name alone never keeps the old numbers: it is looked up, or refused", async () => {
  const clock = { id: "c", type: "clock", zones: [], showWeather: true, latitude: 1, longitude: 2, location: "Old", workspace: "0,0" };
  let places = [LISBON], saved;
  const { owner } = canvas(clock, { "WeatherRpc.findPlaces": () => ({ ok: true, places }), "OSConfigurationRpc.saveSettings": ({ settings }) => { saved = structuredClone(settings); }, "OSConfigurationRpc.getSettings": () => saved });
  globalThis.localStorage ??= { setItem() {}, getItem() { return null; }, removeItem() {} };
  const contract = owner.initializeCapabilities(), target = { widgetId: "c", workspace: "0,0" };
  try {
    const set = value => contract.execute("desktop.widget.clock.configure", { ...target, value });
    await set({ location: "lisbon" });
    assert.deepEqual([clock.location, clock.latitude, clock.longitude], ["Lisbon", 38.72, -9.13]);
    places = [];
    await assert.rejects(set({ location: "Nowhere" }), { code: "PLACE_NOT_FOUND" });
    assert.equal(clock.location, "Lisbon");
    await set({ latitude: 5, longitude: 6 });
    assert.equal(clock.location, "", "new numbers are not shown under the old name");
    await set({ location: "" });
    assert.equal(owner.readWidgetClock(target).latitude, undefined, "empty: the time zone's city again");
  } finally { contract.destroy(); clearTimeout(owner._saveTimer); }
});

test("W2 the settings save a place only after it was chosen from what was found", async () => {
  const nodes = { "[name=place]": { value: "Lis", addEventListener() {} }, "[data-place-find]": { addEventListener() {} }, "[data-place-note]": {}, "[data-place-results]": { innerHTML: "" } };
  let checked = null, answer = { ok: true, places: [LISBON, { ...LISBON, region: "Maine", country: "United States", latitude: 44, longitude: -70 }] };
  const field = new WeatherPlaceField({ t }, { find: async () => answer, location: "Old" });
  field.mount({ querySelector: selector => selector === "[name=foundPlace]:checked" ? checked : nodes[selector] });
  assert.equal(field.value(), undefined, "typed, but not looked up");
  await field.search();
  assert.match(nodes["[data-place-results]"].innerHTML, /Lisbon, Lisbon, Portugal[\s\S]*Lisbon, Maine, United States/u);
  checked = { value: "1" };
  assert.deepEqual(field.value(), { location: "Lisbon", latitude: 44, longitude: -70 });
  answer = { ok: false };
  await field.search();
  assert.match(nodes["[data-place-note]"].textContent, /can't be looked up right now/u);
  nodes["[name=place]"].value = "Old"; assert.equal(field.value(), null, "unchanged");
  nodes["[name=place]"].value = ""; assert.deepEqual(field.value(), { location: "" });
});

test("W5 the apps of Quick Links can be set; an app that is not installed is refused and nothing changes", async () => {
  const files = { appId: "org.appmage.Files", label: "Files", icon: "folder2-open" };
  const widget = { id: "q", type: "quicklinks", links: [files, { appId: "org.appmage.Terminal", label: "Terminal" }], workspace: "0,0" };
  let saved;
  const { owner } = canvas(widget, { "DesktopAppRegistryRpc.listApps": [{ id: "org.appmage.Mail", name: "Mail", icon: "mail" }], "OSConfigurationRpc.saveSettings": ({ settings }) => { saved = structuredClone(settings); }, "OSConfigurationRpc.getSettings": () => saved });
  globalThis.localStorage ??= { setItem() {}, getItem() { return null; }, removeItem() {} };
  const contract = owner.initializeCapabilities(), set = value => contract.execute("desktop.widget.quicklinks.set", { widgetId: "q", workspace: "0,0", value });
  try {
    await set(["org.appmage.Mail", "org.appmage.Files"]);
    assert.deepEqual(widget.links, [{ appId: "org.appmage.Mail", label: "Mail", image: "mail" }, files]);
    await assert.rejects(set(["org.example.Missing"]), { code: "TARGET_NOT_FOUND" });
    await assert.rejects(set(["org.appmage.Mail", "org.appmage.Mail"]), { code: "INVALID_COMMAND_INPUT" });
    assert.equal(widget.links.length, 2);
  } finally { contract.destroy(); clearTimeout(owner._saveTimer); }
});

test("W6 the month starts on the person's first weekday, with names in their language", () => {
  const { owner } = canvas({ id: "x", type: "calendar" }, {});
  owner.appClient = { tx: { currentLanguage: "es" } };
  const before = globalThis.localStorage;
  try {
    for (const [stored, names, blanks] of [["1", "LMXJVSD", 4], ["0", "DLMXJVS", 5]]) {
      globalThis.localStorage = { getItem: () => stored };
      const html = owner.calendarMarkup({ viewYear: 2026, viewMonth: 0 }); // 1 January 2026 is a Thursday
      assert.equal([...html.matchAll(/<em[^>]*>(.)<\/em>/gu)].map(match => match[1]).join(""), names);
      assert.equal(html.match(/<span><\/span>/gu)?.length ?? 0, blanks - 1);
      assert.match(html, /enero/u);
    }
  } finally { globalThis.localStorage = before; }
});

test("W7 a system monitor that can't be read is said", () => {
  const { owner, body } = canvas({ id: "s", type: "system" }, {});
  owner.renderSystemWidget(body, {}, null);
  assert.match(body.innerHTML, /skeleton/u);
  owner._systemMetricsFailed = true;
  owner.renderSystemWidget(body, {}, null);
  assert.match(body.innerHTML, /can&#39;t be read right now/u);
});

test("W8 a change that can't be saved is said and saved later", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const { owner, calls } = canvas({ id: "n", type: "notes", text: "keep me" }, { "OSConfigurationRpc.saveSettings": () => { if (full) throw new Error("no room"); } });
  let full = true;
  owner.element.querySelector = () => null;
  await assert.rejects(owner.persistLayout());
  assert.match(owner.element.added.textContent, /isn't saved yet/u);
  owner.element.querySelector = () => owner.element.added;
  full = false;
  context.mock.timers.tick(15_000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.length, 2);
  assert.equal(owner.element.added.hidden, true);
  assert.equal(calls[1][1].settings.widgets[0].text, "keep me");
});
