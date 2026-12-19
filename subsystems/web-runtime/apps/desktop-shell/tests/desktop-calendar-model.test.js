import test from "node:test";
import assert from "node:assert/strict";
import { calendarMonthModel, calendarWorldClocks, validCalendarTimezone } from "../src/client/DesktopCalendarModel.js";
import { OsCalendarPanel } from "../src/client/components/overlays/OsCalendarPanel.js";

test("world-clock configuration is bounded, deduplicated and rejects malformed zones", () => {
  assert.deepEqual(calendarWorldClocks({}), []);
  assert.deepEqual(calendarWorldClocks([null, {}, 42, "bad/timezone", 'UTC\" onclick=\"bad', "UTC", "UTC", "Asia/Tokyo"]), ["UTC", "Asia/Tokyo"]);
  assert.equal(validCalendarTimezone({}), null);
  assert.equal(validCalendarTimezone("x".repeat(129)), null);
  assert.deepEqual(calendarWorldClocks([...Array(32).fill(null), "UTC"]), []);
});

test("world-clock translated labels are escaped in both markup contexts", () => {
  const owner = Object.create(OsCalendarPanel.prototype);
  const grid = { innerHTML: "" };
  owner.container = { querySelector: () => grid };
  owner.worldClocks = ["UTC"];
  owner.t = () => '<img src=x onerror="bad">';
  owner.rebuildClocksSection();
  assert.equal(grid.innerHTML.includes("<img"), false);
  assert.ok(grid.innerHTML.includes("&lt;img"));
  assert.ok(grid.innerHTML.includes('data-i18n="UTC"'));
});

test("locale application rejects invalid configuration without mutating its input", () => {
  const owner = Object.create(OsCalendarPanel.prototype);
  const settings = Object.freeze({ worldClocks: Object.freeze([null, "UTC", "UTC"]), timezone: {}, use24h: false });
  owner.applyLocaleSettings(settings);
  assert.deepEqual(owner.worldClocks, ["UTC"]);
  assert.equal(owner.systemTimezone, ""); assert.equal(owner.use24h, false);
  owner.applyLocaleSettings(null);
  assert.equal(owner.worldClocks.length, 4); assert.equal(owner.use24h, true);
});

test("deactivation cancels both clock schedules and invalidates marker requests", () => {
  const owner = Object.create(OsCalendarPanel.prototype);
  owner.active = true; owner._markerGeneration = 4;
  owner._clockTimeout = setTimeout(() => assert.fail("Detached calendar timeout ran"), 10000);
  owner._clockInterval = setInterval(() => assert.fail("Detached calendar interval ran"), 10000);
  owner.deactivate();
  assert.equal(owner.active, false); assert.equal(owner._markerGeneration, 5);
  assert.equal(owner._clockTimeout, null); assert.equal(owner._clockInterval, null);
});

test("calendar month includes every real day, leap rules and weekday padding", () => {
  for (const [date, days] of [["2024-02-15", 29], ["2025-02-15", 28], ["2026-01-15", 31], ["2026-04-15", 30], ["2100-02-15", 28]]) {
    const model = calendarMonthModel(new Date(`${date}T12:00:00Z`), "UTC");
    const cells = model.cells.filter(Boolean);
    assert.equal(model.days, days); assert.equal(cells.length, days);
    assert.deepEqual(cells.map(item => item.day), Array.from({ length: days }, (_, index) => index + 1));
    assert.equal(model.cells.length % 7, 0); assert.equal(cells.filter(item => item.today).length, 1);
  }
  assert.equal(calendarMonthModel(new Date("2026-08-15T12:00:00Z"), "UTC").cells.length, 42);
});
test("calendar semantic date and marker month follow configured timezone, not machine date", () => {
  const now = new Date("2026-03-01T00:30:00Z");
  const west = calendarMonthModel(now, "America/Los_Angeles");
  assert.equal(west.date, "2026-02-28"); assert.equal(west.month, 2);
  assert.equal(calendarMonthModel(now, "Asia/Kolkata").date, "2026-03-01");
  assert.throws(() => calendarMonthModel(now, "bad/timezone"), RangeError);
  assert.throws(() => calendarMonthModel(now, "UTC", 2), TypeError);
});

test("calendar marker response after dismissal cannot alter the cached panel", async () => {
  const owner = Object.create(OsCalendarPanel.prototype);
  owner.active = true; owner.systemTimezone = "UTC";
  owner.container = { isConnected: true };
  owner._calendarMonth = calendarMonthModel(new Date(), "UTC");
  let resolve, applied = 0;
  owner.rpc = async () => new Promise(done => { resolve = done; });
  owner.applyMonthMarkers = () => { applied++; };
  const pending = owner.fetchMonthMarkers();
  owner.deactivate();
  resolve({}); await pending;
  assert.equal(applied, 0); assert.equal(owner._calendarMarkers, undefined);
});

test("calendar marker response belongs to its exact mounted container", async () => {
  const owner = Object.create(OsCalendarPanel.prototype);
  owner.active = true; owner.systemTimezone = "UTC";
  owner.container = { isConnected: true };
  owner._calendarMonth = calendarMonthModel(new Date(), "UTC");
  let resolve, applied = 0;
  owner.rpc = async () => new Promise(done => { resolve = done; });
  owner.applyMonthMarkers = () => { applied++; };
  const pending = owner.fetchMonthMarkers();
  owner.container = { isConnected: true };
  resolve({}); await pending;
  assert.equal(applied, 0); assert.equal(owner._calendarMarkers, undefined);
});
