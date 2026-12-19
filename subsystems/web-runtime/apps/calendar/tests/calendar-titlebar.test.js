// Calendar: Today, Previous and Next lead; the period is the title; search in the centre;
// the view menu and Sync trail. Each bar item is a calendar command (no bar-only path), the
// in-page header is gone (only the search results remain), and the real declaration fits at
// 1200 and 400 px in both directions.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { CalendarStateStore } from "../src/client/CalendarStateStore.js";
import { CalendarHeader } from "../src/client/components/CalendarHeader.js";
import { calendarComponent, destroyCalendarComponent } from "./helpers/calendar-component-fixture.js";
import { clickEveryTitlebarItem } from "../../system-ui-server/tests/helpers/titlebar-clicks.js";
import { findChrome, measureTitlebar, layoutProblems } from "../../system-ui-server/tests/helpers/titlebar-layout.js";

function app() {
  const store = new CalendarStateStore({ rpc: async () => ({}) });
  const component = calendarComponent(store);
  component.header = new CalendarHeader(store);
  return component;
}

test("every Calendar title bar item runs its own calendar command", async () => {
  const component = app();
  try {
    component.store.state.activeView = "week";
    const clicks = await clickEveryTitlebarItem(component, { query: "dentist" });
    assert.deepEqual(clicks.map(c => [c.item, c.ran]), [
      ["calendar.today", ["calendar.navigate", { direction: "today" }]],
      ["calendar.previous", ["calendar.navigate", { direction: "previous" }]],
      ["calendar.next", ["calendar.navigate", { direction: "next" }]],
      ["calendar.search.set", ["calendar.search.set", { query: "dentist" }]],
      ["calendar.view/month", ["calendar.view.set", { view: "month" }]],
      ["calendar.view/week", ["calendar.view.set", { view: "week" }]],
      ["calendar.view/day", ["calendar.view.set", { view: "day" }]],
      ["calendar.view/agenda", ["calendar.view.set", { view: "agenda" }]],
      ["calendar.sync.now", ["calendar.sync.now", {}]]
    ]);
    assert.ok(clicks.every(c => c.count === 1));
    const spec = component.titlebarSpec();
    assert.equal(spec.trailing[0].label(), "Week", "the view menu names the current view");
    assert.deepEqual(spec.trailing[0].items.map(row => row.checked()), [false, true, false, false]);
    component.store.state.currentDate = new Date(2026, 11, 14); component.store.state.activeView = "month";
    assert.equal(spec.title.text(), new Date(2026, 11, 14).toLocaleString("default", { month: "long", year: "numeric" }), "the title is the period shown");
  } finally { destroyCalendarComponent(component); }
});

test("the in-page header is gone: only the search results remain under the bar", async () => {
  const source = await readFile(new URL("../src/client/components/CalendarHeader.js", import.meta.url), "utf8");
  for (const id of ["btn-today", "btn-prev", "btn-next", "calendar-search-input", "view-switch-btn", "btn-sync-now"]) assert.ok(!source.includes(id), `${id} is not rendered in the page any more`);
  assert.match(source, /calendar-search-dropdown/u);
});

const chrome = await findChrome();
test("Calendar's title bar fits at 1200 and 400 px, in both directions", { skip: !chrome && "no headless Chrome", timeout: 60_000 }, async () => {
  const component = app();
  try {
    component.store.state.currentDate = new Date(2026, 8, 14); component.store.state.activeView = "month";
    const stills = process.env.TITLEBAR_STILLS || null;
    const ltr = await measureTitlebar(chrome, component.titlebarSpec(), { appName: "Calendar", stills, name: "calendar" });
    const rtl = await measureTitlebar(chrome, component.titlebarSpec(), { appName: "Calendar", widths: [400], dir: "rtl", stills, name: "calendar" });
    for (const [width, result] of [...Object.entries(ltr), ["400-rtl", rtl[400]]]) assert.deepEqual(layoutProblems(result, parseInt(width, 10)), [], `${width}: ${JSON.stringify(result)}`);
    assert.deepEqual(ltr[1200].steps, [], "nothing collapses at 1200 px");
    assert.ok(ltr[400].shown.includes("Previous") && ltr[400].shown.includes("Next"), `Previous and Next stay on a phone: ${ltr[400].shown}`);
  } finally { destroyCalendarComponent(component); }
});
