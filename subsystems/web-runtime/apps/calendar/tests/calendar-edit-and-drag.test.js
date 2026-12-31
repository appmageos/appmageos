// Spec: docs/usage.md, "Expected behaviour" / "Repeating events". A zone east of UTC, where a
// morning event's UTC date is the previous day.
import test, { after } from "node:test";
const zoneBefore = process.env.TZ || Intl.DateTimeFormat().resolvedOptions().timeZone;
process.env.TZ = "Asia/Kolkata";
after(() => { process.env.TZ = zoneBefore; }); // the next file runs in the same process
import assert from "node:assert/strict";
import { EventEditorModal } from "../src/client/components/EventEditorModal.js";
import { CalendarMonthView } from "../src/client/components/CalendarMonthView.js";

const fields = { title: "Standup", allDay: false, start: "2031-03-21T03:30:00.000Z", end: "2031-03-21T04:00:00.000Z", recurrence: "weekly" };

test("saving an occurrence updates it by its occurrence id with the chosen scope; it is never re-created", () => {
  const occurrence = { id: "m_2031-03-21T03:30:00.000Z", isOccurrence: true, recurringScope: "event" };
  const { commandId, input } = EventEditorModal.submission(occurrence, fields, "weekly", "cal");
  assert.equal(commandId, "calendar.event.update");
  assert.equal(input.eventId, occurrence.id);
  assert.equal(input.scope, "event");
});

test("an untouched Repeat choice is not sent, so the stored rule (BYDAY, COUNT, UNTIL) is kept", () => {
  assert.equal("recurrence" in EventEditorModal.submission({ id: "e1" }, fields, "weekly", "cal").input, false);
  assert.equal(EventEditorModal.submission({ id: "e1" }, { ...fields, recurrence: "none" }, "weekly", "cal").input.recurrence, "none");
  const created = EventEditorModal.submission({}, fields, "none", "cal");
  assert.deepEqual([created.commandId, created.input.recurrence, created.input.calendarId], ["calendar.event.create", "weekly", "cal"]);
});

test("dragging a timed event keeps its local time of day and length on the target day", () => {
  // 08:00-09:00 India time on 14 March is 02:30-03:30 UTC.
  const occ = { id: "e1", allDay: false, startAtUtc: "2031-03-14T02:30:00.000Z", endAtUtc: "2031-03-14T03:30:00.000Z" };
  assert.deepEqual(CalendarMonthView.movePayload(occ, "2031-03-20"), { eventId: "e1", allDay: false, start: "2031-03-20T02:30:00.000Z", end: "2031-03-20T03:30:00.000Z" });
  // 02:00 India time on 14 March is 20:30 UTC on 13 March: the move must land on the local target day.
  const early = { id: "e2", allDay: false, startAtUtc: "2031-03-13T20:30:00.000Z", endAtUtc: "2031-03-13T21:00:00.000Z" };
  assert.equal(new Date(CalendarMonthView.movePayload(early, "2031-03-20").start).getDate(), 20);
});

test("dragging a multi-day all-day event keeps its length", () => {
  const occ = { id: "e3", allDay: true, startDate: "2031-03-14", endDate: "2031-03-16" };
  assert.deepEqual(CalendarMonthView.movePayload(occ, "2031-03-30"), { eventId: "e3", allDay: true, start: "2031-03-30", end: "2031-04-01" });
});
