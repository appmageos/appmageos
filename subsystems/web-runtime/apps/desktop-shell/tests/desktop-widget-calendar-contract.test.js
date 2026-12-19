import test from "node:test";
import assert from "node:assert/strict";
import { OsDesktopCanvas } from "../src/client/components/desktop/OsDesktopCanvas.js";
import { createCanvasFixture } from "./helpers/desktop-canvas-fixture.js";
import { calendarWidgetState, validWidgetCalendarDate } from "../src/client/DesktopWidgetModel.js";

function fixture() {
  const owner = createCanvasFixture();
  owner.currentWorkspaceKey = "0,0";
  owner.layout = { widgets: [{ id: "owned", type: "calendar", workspace: "0,0", viewYear: 2024, viewMonth: 1, selectedDate: "2024-02-29" }] };
  owner.isOnCurrentWorkspace = widget => widget.workspace === owner.currentWorkspaceKey;
  let saved = structuredClone(owner.layout);
  owner.flushLayout = async () => { saved = structuredClone(owner.layout); };
  owner.rpc = async () => structuredClone(saved);
  const contract = owner.initializeCapabilities();
  return { owner, contract, saved: () => saved, target: { widgetId: "owned", workspace: "0,0" } };
}

test("Calendar widget pure dates reject overflow, invalid leap days and translated identity", () => {
  const widget = {}; const before = structuredClone(widget);
  assert.deepEqual(calendarWidgetState(widget, new Date(2024, 1, 29, 12)), { year: 2024, month: 2, selectedDate: "2024-02-29" });
  assert.deepEqual(widget, before);
  for (const value of ["2023-02-29", "2024-02-30", "2024-13-01", "2024-00-01", "2024-01-00", "2024-1-01", "0099-01-01", "２０２４-０１-０１", "bad"]) assert.equal(validWidgetCalendarDate(value), false, value);
  for (const value of ["2024-02-29", "2000-02-29", "0100-01-01", "9999-12-31"]) assert.equal(validWidgetCalendarDate(value), true, value);
  const owner = createCanvasFixture(); owner.t = value => value;
  assert.ok(owner.calendarMarkup({ viewYear: 100, viewMonth: 0, selectedDate: "0100-01-01" }).includes('data-calendar-date="0100-01-01"'));
});

test("real Calendar contract verifies saved fields, rejects invalid/stale/ambiguous targets before writes", async () => {
  const f = fixture();
  try {
    for (const [command, value] of [["month.set", { year: 2025, month: 12 }], ["date.select", "2025-12-31"]]) {
      const result = await f.contract.execute(`desktop.widget.calendar.${command}`, { ...f.target, value });
      assert.equal(result.verification.passed, true);
      assert.equal(result.verification.evidence.scope, "persisted-widget-fields");
    }
    const before = structuredClone(f.owner.layout);
    await assert.rejects(f.contract.execute("desktop.widget.calendar.date.select", { ...f.target, value: "2025-02-29" }), { code: "INVALID_COMMAND_INPUT" });
    await assert.rejects(f.contract.execute("desktop.widget.calendar.month.set", { ...f.target, value: { year: 2024, month: 13 } }), { code: "INVALID_COMMAND_INPUT" });
    await assert.rejects(f.contract.execute("desktop.widget.calendar.today", { ...f.target, workspace: "1,0" }), { code: "STALE_TARGET" });
    await assert.rejects(f.contract.execute("desktop.widget.calendar.today", { ...f.target, widgetId: "missing" }), { code: "TARGET_NOT_FOUND" });
    assert.deepEqual(f.owner.layout, before);
    f.owner.layout.widgets.push(structuredClone(f.owner.layout.widgets[0]));
    await assert.rejects(f.contract.execute("desktop.widget.calendar.today", f.target), { code: "AMBIGUOUS_TARGET" });
    f.owner.layout.widgets.pop();
    f.owner.flushLayout = async () => {};
    await assert.rejects(f.contract.execute("desktop.widget.calendar.month.set", { ...f.target, value: { year: 2020, month: 1 } }), { code: "VERIFICATION_FAILED" });
    f.owner.flushLayout = async () => { f.owner.currentWorkspaceKey = "1,0"; };
    await assert.rejects(f.contract.execute("desktop.widget.calendar.today", f.target), { code: "STALE_TARGET" });
  } finally { f.contract.destroy(); }
});

test("Calendar human buttons reuse semantic commands, with month rollover and detached binding retirement", () => {
  const f = fixture();
  const bindings = new Map(); let releases = 0;
  const prev = {}, next = {}, today = {}, date = { dataset: { calendarDate: "2024-12-12" } };
  const body = { dataset: {}, querySelector: selector => ({ "[data-calendar-prev]": prev, "[data-calendar-next]": next, "[data-calendar-today]": today })[selector], querySelectorAll: () => [date] };
  f.owner.releaseCommandBindings = () => { releases++; bindings.clear(); };
  f.owner.bindCommand = (element, binding) => bindings.set(element, binding);
  f.owner.calendarMarkup = () => "";
  const widget = f.owner.layout.widgets[0]; widget.viewMonth = 11;
  try {
    for (let index = 0; index < 20; index++) { body.dataset.renderedCalendar = ""; f.owner.renderCalendarWidget(body, widget, new Date()); }
    assert.equal(releases, 20); assert.equal(bindings.size, 4);
    assert.deepEqual(bindings.get(next).input().value, { year: 2025, month: 1 });
    assert.deepEqual(bindings.get(prev).input().value, { year: 2024, month: 11 });
    assert.equal(bindings.get(date).commandId, "desktop.widget.calendar.date.select");
    assert.equal(bindings.get(today).commandId, "desktop.widget.calendar.today");
  } finally { f.contract.destroy(); }
});
