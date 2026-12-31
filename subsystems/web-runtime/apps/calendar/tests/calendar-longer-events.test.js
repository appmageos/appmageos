// Spec: docs/usage.md, "Longer events". The real views; the page is a stand-in that keeps the drawn text.
import test from "node:test";
import assert from "node:assert/strict";
import { CalendarMonthView } from "../src/client/components/CalendarMonthView.js";
import { CalendarWeekView } from "../src/client/components/CalendarWeekView.js";
import { CalendarAgendaView } from "../src/client/components/CalendarAgendaView.js";
import { dayMinutes, eventDays, eventWhen } from "../src/client/dates.js";
import GoogleProvider from "../../system-ui-server/src/server/accounts/providers/GoogleProvider.js";
import { IcsParserSerializer } from "../../system-ui-server/src/server/calendar/IcsParserSerializer.js";

const at = (day, hour, minute = 0) => new Date(2031, 2, day, hour, minute).toISOString(); // local, March 2031
const calendars = [{ id: "c", name: "Mine", color: "#3b82f6" }];
const trip = { id: "trip", calendarId: "c", title: "Trip", allDay: true, startDate: "2031-03-12", endDate: "2031-03-14" };
const night = { id: "night", calendarId: "c", title: "Night train", startAtUtc: at(12, 22), endAtUtc: at(13, 6, 30) };
const fair = { id: "fair", calendarId: "c", title: "Fair", startAtUtc: at(17, 9), endAtUtc: at(19, 17) };
const party = { id: "party", calendarId: "c", title: "Party", startAtUtc: at(20, 20), endAtUtc: at(21, 0) };

function draw(View, occurrences, currentDate) {
  const view = new View({ state: { calendars, occurrences, currentDate, firstDayOfWeek: 1, use24h: true }, t: (key) => key });
  view.container = { innerHTML: "", querySelectorAll: () => [], querySelector: () => null };
  view.render(view.store.state);
  return view.container.innerHTML;
}
/** The days (data-date) a piece of the page with this event stands in. */
const daysOf = (html, id, column) => html.split(new RegExp(`<div class="${column}[^"]*" data-date="`, "u")).slice(1)
  .filter((part) => part.includes(`data-event-id="${id}"`)).map((part) => part.slice(0, 10));

test("an occurrence touches each of its days, and not one that begins when it ends", () => {
  assert.deepEqual(eventDays(trip), ["2031-03-12", "2031-03-13", "2031-03-14"]);
  assert.deepEqual(eventDays(night), ["2031-03-12", "2031-03-13"]);
  assert.deepEqual(eventDays(party), ["2031-03-20"]);
  assert.deepEqual([dayMinutes(night, "2031-03-12"), dayMinutes(night, "2031-03-13"), dayMinutes(party, "2031-03-20")], [{ start: 1320, end: 1440 }, { start: 0, end: 390 }, { start: 1200, end: 1440 }]);
});

test("the month shows a longer event on each day", () => {
  const html = draw(CalendarMonthView, [trip, night, fair, party], new Date(2031, 2, 1));
  assert.deepEqual(daysOf(html, "trip", "month-grid-cell"), ["2031-03-12", "2031-03-13", "2031-03-14"]);
  assert.deepEqual(daysOf(html, "night", "month-grid-cell"), ["2031-03-12", "2031-03-13"]);
  assert.deepEqual(daysOf(html, "fair", "month-grid-cell"), ["2031-03-17", "2031-03-18", "2031-03-19"]);
  assert.deepEqual(daysOf(html, "party", "month-grid-cell"), ["2031-03-20"]);
});

test("the week shows a night in both columns with its hours, and longer ones above the hours", () => {
  const html = draw(CalendarWeekView, [trip, night], new Date(2031, 2, 12));
  assert.deepEqual(daysOf(html, "night", "time-grid-day-column"), ["2031-03-12", "2031-03-13"]);
  assert.deepEqual(daysOf(html, "trip", "allday-day-col"), ["2031-03-12", "2031-03-13", "2031-03-14"]);
  const heights = [...html.matchAll(/top: ([\d.]+)%; height: ([\d.]+)%/gu)].map(([, top, height]) => [Math.round(top * 14.4), Math.round(height * 14.4)]);
  assert.deepEqual(heights, [[1320, 120], [0, 390]]);
  assert.deepEqual(daysOf(draw(CalendarWeekView, [fair], new Date(2031, 2, 18)), "fair", "allday-day-col"), ["2031-03-17", "2031-03-18", "2031-03-19"]);
});

test("the agenda lists a longer event under each day from the chosen one on", () => {
  const html = draw(CalendarAgendaView, [trip, night], new Date(2031, 2, 13));
  const groups = html.split('class="agenda-day-group"').slice(1);
  assert.deepEqual(groups.map((group) => [group.includes('data-event-id="trip"'), group.includes('data-event-id="night"')]), [[true, true], [true, false]]);
  assert.match(groups[0], /… – 0?6:30/u);
});

test("the details name the first and the last day", () => {
  assert.equal(eventWhen(trip, { language: "en" }), "Wednesday, March 12 – Friday, March 14 (All Day)");
  assert.equal(eventWhen(night, { language: "en" }), "Wednesday, March 12, 22:00 – Thursday, March 13, 06:30");
  assert.equal(eventWhen({ ...night, endAtUtc: at(12, 23) }, { language: "en" }), "Wednesday, March 12 · 22:00 – 23:00");
});

test("a longer event taken by its second day lands with that day on the target", () => {
  const { start, end } = CalendarMonthView.movePayload(trip, "2031-03-20", "2031-03-13");
  assert.deepEqual([start, end], ["2031-03-19", "2031-03-21"]);
  assert.equal(CalendarMonthView.movePayload(night, "2031-04-01", "2031-03-13").start, new Date(2031, 2, 31, 22).toISOString());
});

test("Google's and a file's end of an all-day event is the day after its last one", () => {
  const google = new GoogleProvider();
  const read = google._googleEventToCanonical({ id: "g", start: { date: "2031-03-12" }, end: { date: "2031-03-15" } });
  assert.deepEqual([read.startDate, read.endDate], ["2031-03-12", "2031-03-14"]);
  assert.deepEqual(google._canonicalToGoogleEvent({ ...trip }).end, { date: "2031-03-15" });
  assert.deepEqual(google._canonicalToGoogleEvent({ ...trip, endDate: trip.startDate }).end, { date: "2031-03-13" });
  const file = IcsParserSerializer.serializeIcs([{ ...trip, attendees: [], reminders: [] }]);
  assert.match(file, /DTEND;VALUE=DATE:20310315/u);
  const [back] = IcsParserSerializer.parseIcs(file);
  assert.deepEqual([back.startDate, back.endDate], ["2031-03-12", "2031-03-14"]);
});

test("a file's event without an end is one day, a moment, or as long as its DURATION", () => {
  const read = (lines) => IcsParserSerializer.parseIcs(["BEGIN:VCALENDAR", "BEGIN:VEVENT", "UID:1", ...lines, "END:VEVENT", "END:VCALENDAR"].join("\r\n"))[0];
  assert.equal(read(["DTSTART;VALUE=DATE:20310312"]).endDate, "2031-03-12");
  assert.equal(read(["DTSTART;VALUE=DATE:20310312", "DURATION:P3D"]).endDate, "2031-03-14");
  assert.equal(read(["DTSTART:20310312T100000Z", "DURATION:PT1H30M"]).endAtUtc, "2031-03-12T11:30:00.000Z");
  assert.equal(read(["DTSTART:20310312T100000Z"]).endAtUtc, "2031-03-12T10:00:00.000Z");
});
