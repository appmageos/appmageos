import test from "node:test";
import assert from "node:assert/strict";
import { validatedClockZones } from "../src/client/DesktopWidgetModel.js";
import { OsDesktopCanvas } from "../src/client/components/desktop/OsDesktopCanvas.js";
import { createCanvasFixture } from "./helpers/desktop-canvas-fixture.js";

test("layout reload preserves explicit weather-off and defaults legacy missing values on", () => {
  const owner = createCanvasFixture();
  const layout = owner.normalizeLayout({ widgets: [
    { id: "off", type: "clock", showWeather: false },
    { id: "legacy", type: "clock" }, { id: "weather", type: "weather" }
  ] });
  assert.equal(layout.widgets.find(item => item.id === "off").showWeather, false);
  assert.equal(layout.widgets.find(item => item.id === "legacy").showWeather, true);
  assert.equal(layout.widgets.find(item => item.id === "weather").showWeather, true);
});

test("zone validation accepts platform aliases and rejects malformed or unbounded lists", () => {
  assert.deepEqual(validatedClockZones([" UTC ", "Asia/Calcutta"]), ["UTC", "Asia/Calcutta"]);
  assert.deepEqual(validatedClockZones([]), []);
  for (const invalid of [null, "UTC", [7], [""], ["Not/A_Timezone"], ["x".repeat(129)], Array(65).fill("UTC")])
    assert.throws(() => validatedClockZones(invalid), { code: "INVALID_TIME_ZONE" });
});

test("invalid persisted Clock/World zones cannot stop later widgets or rewrite stored data; correction refreshes again", () => {
  for (const type of ["clock", "world"]) {
    const owner = createCanvasFixture();
    const broken = { id: "bad", type, zones: ["Not/A_Timezone"] };
    owner.layout = { widgets: [broken, { id: "next", type: "timer" }] }; owner.localeSettings = { use24h: true }; owner.t = value => value;
    owner.renderTimerWidget = () => { calls++; }; owner.renderClockWidget = () => { rendered++; };
    let calls = 0, rendered = 0;
    const body = { dataset: { renderedWorld: "previous", renderedClock: "previous" } }, other = { dataset: {} };
    const host = { querySelector: selector => selector.includes('"bad"') ? body : other };
    const before = structuredClone(owner.layout);
    owner.refreshWidgets(host);
    assert.match(body.textContent, /time zones isn't known/u); assert.equal(calls, 1); assert.equal(rendered, 0);
    assert.deepEqual(owner.layout, before); assert.equal(body.dataset.renderedWorld, undefined);
    broken.zones = ["UTC"]; owner.refreshWidgets(host);
    assert.equal(calls, 2);
    if (type === "world") assert.match(body.innerHTML, /world-row/u); else assert.equal(rendered, 1);
  }
});

test("actual configuration rejects zones before presentation, weather or persistence mutation", () => {
  const owner = createCanvasFixture(), widget = { id: "owned", type: "world", zones: ["UTC"], opacity: .9 };
  owner.currentWorkspaceKey = "0,0"; owner.layout = { widgets: [widget] }; owner.isOnCurrentWorkspace = () => true;
  let submit, saves = 0, mutations = 0, removed = false; const region = {};
  const form = { addEventListener: (_event, handler) => { submit = handler; }, appendChild() {} };
  const dialog = { setAttribute() {}, querySelectorAll: () => [], remove: () => { removed = true; },
    querySelector: selector => selector === "form" ? form : selector === "[data-clock-zone-error]" ? region : { addEventListener() {} } };
  owner.element = { querySelector() {}, appendChild() {} }; owner.el = () => dialog;
  owner.widgetSizePresets = () => ({ default: { w: 320, h: 220 } }); owner.widgetTitle = () => "World"; owner.t = value => value;
  owner.commitWidgetPresentation = () => { mutations++; }; owner.saveLayout = () => { saves++; }; owner.rerender = () => {};
  const FormDataBefore = globalThis.FormData;
  globalThis.FormData = class { get(key) { return key === "zones" ? "Not/A_Timezone" : key === "size" ? "default" : ".5"; } };
  try {
    owner.showWidgetConfiguration(widget); submit({ preventDefault() {}, currentTarget: form });
    assert.match(region.textContent, /time zones isn't known/u); assert.equal(mutations, 0); assert.equal(saves, 0); assert.equal(removed, false);
    assert.deepEqual(widget, { id: "owned", type: "world", zones: ["UTC"], opacity: .9 });
  } finally { globalThis.FormData = FormDataBefore; }
});

function clockFixture(type = "clock") {
  const owner = createCanvasFixture(), widget = { id: "owned", type, workspace: "0,0", zones: ["UTC"], showWeather: true, latitude: 12, longitude: 77, location: "kept", custom: { keep: true } };
  owner.layout = { widgets: [widget, { id: "other", type: "notes", text: "keep" }] };
  owner.currentWorkspaceKey = "0,0"; owner.isOnCurrentWorkspace = item => item.workspace === "0,0";
  owner.saveLayout = () => {}; owner.rerender = async () => {};
  let saved = structuredClone(owner.layout);
  owner.flushLayout = async () => { saved = structuredClone(owner.layout); };
  owner.rpc = async () => saved;
  const contract = owner.initializeCapabilities();
  return { owner, widget, contract, target: { widgetId: "owned", workspace: "0,0" } };
}

test("Clock shared configuration verifies saved fields and refuses invalid, stale, ambiguous and no-save outcomes", async () => {
  const f = clockFixture();
  try {
    const change = { showWeather: false, location: " Owned place ", latitude: 0, longitude: 0, zones: [" UTC ", "Asia/Calcutta"] };
    const answer = await f.contract.execute("desktop.widget.clock.configure", { ...f.target, value: change });
    assert.equal(answer.verification.passed, true);
    assert.equal(answer.verification.evidence.scope, "persisted-preferences-not-weather-fetch");
    assert.deepEqual(f.owner.readWidgetClock(f.target), { type: "clock", zones: ["UTC", "Asia/Calcutta"], showWeather: false, location: "Owned place", latitude: 0, longitude: 0 });
    assert.deepEqual(f.widget.custom, { keep: true }); assert.equal(f.owner.layout.widgets[1].text, "keep");
    for (const value of [{}, { zones: ["bad/zone"], showWeather: true }, { latitude: 91 }, { longitude: NaN }, { location: "x".repeat(257) }, { showWeather: "false" }, { unknown: true }]) {
      const snapshot = structuredClone(f.owner.layout);
      await assert.rejects(f.contract.execute("desktop.widget.clock.configure", { ...f.target, value }));
      assert.deepEqual(f.owner.layout, snapshot);
    }
    await assert.rejects(f.contract.execute("desktop.widget.clock.configure", { ...f.target, workspace: "other", value: { zones: [] } }), { code: "STALE_TARGET" });
    f.owner.layout.widgets.push(structuredClone(f.widget));
    await assert.rejects(f.contract.execute("desktop.widget.clock.configure", { ...f.target, value: { zones: [] } }), { code: "AMBIGUOUS_TARGET" });
    f.owner.layout.widgets.pop(); f.owner.flushLayout = async () => {};
    await assert.rejects(f.contract.execute("desktop.widget.clock.configure", { ...f.target, value: { zones: [] } }), { code: "VERIFICATION_FAILED" });
  } finally { f.contract.destroy(); }
});

test("World accepts only zones; replaced widget and changed verification workspace do not retarget", async () => {
  const f = clockFixture("world");
  try {
    await assert.rejects(f.contract.execute("desktop.widget.clock.configure", { ...f.target, value: { showWeather: false } }), { code: "INVALID_COMMAND_INPUT" });
    const result = await f.contract.execute("desktop.widget.clock.configure", { ...f.target, value: { zones: [] } });
    assert.equal(result.verification.passed, true); assert.deepEqual(f.owner.readWidgetClock(f.target), { type: "world", zones: [] });
    f.owner.rerender = async () => { f.owner.layout.widgets[0] = structuredClone(f.widget); };
    await assert.rejects(f.contract.execute("desktop.widget.clock.configure", { ...f.target, value: { zones: ["UTC"] } }), { code: "STALE_TARGET" });
    f.owner.rpc = async () => { f.owner.currentWorkspaceKey = "other"; return f.owner.layout; };
    await assert.rejects(f.owner.verifyWidgetClock(f.target, { type: "world", zones: ["UTC"] }), { code: "STALE_TARGET" });
  } finally { f.contract.destroy(); }
});

test("weather-off omits weather markup and invalid existing zones are not partially mutated", () => {
  const f = clockFixture(), body = { dataset: {} };
  f.owner.localeSettings = { timezone: "UTC", use24h: true }; f.owner.readClockWeather = () => ({}); f.owner.escape = value => value;
  f.owner.weatherSummaryMarkup = () => { throw new Error("Disabled weather must not render"); };
  f.widget.showWeather = false;
  f.owner.renderClockWidget(body, f.widget, new Date());
  assert.doesNotMatch(body.innerHTML, /widget-weather-summary/u);
  f.widget.zones = ["bad/zone"]; const before = structuredClone(f.widget);
  assert.throws(() => f.owner.commitWidgetClock(f.widget, { latitude: 0 }), { code: "INVALID_TIME_ZONE" });
  assert.deepEqual(f.widget, before); f.contract.destroy();
});

test("the desktop's clock follows another time zone and the 12-hour clock without a new drawing of the desktop", () => {
  const listeners = {}, body = { dataset: {} }, clock = { id: "c", type: "clock", zones: [], showWeather: false };
  const owner = createCanvasFixture({ appClient: { socket: { on: (name, run) => { listeners[name] = run; } } }, t: (value) => value });
  owner.layout = { widgets: [clock] }; owner.localeSettings = { timezone: "Asia/Tokyo", use24h: true };
  owner.element = { isConnected: true, querySelector: () => body };
  owner.followLocale(); owner.refreshWidgets(owner.element);
  assert.match(body.innerHTML, /Asia\/Tokyo/u);
  listeners.SETTINGS_CHANGED({ name: "dock", settings: { timezone: "Europe/Paris" } }); assert.match(body.innerHTML, /Asia\/Tokyo/u);
  listeners.SETTINGS_CHANGED({ name: "locale", settings: { timezone: "Asia/Kolkata" } });
  assert.match(body.innerHTML, /Asia\/Kolkata/u); assert.doesNotMatch(body.innerHTML, /[AP]M/u);
  listeners.SETTINGS_CHANGED({ name: "locale", settings: { timezone: "Asia/Kolkata", use24h: false } });
  assert.match(body.innerHTML, /[AP]M/u);
});
