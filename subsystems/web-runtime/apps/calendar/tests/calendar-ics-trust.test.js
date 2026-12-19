// Spec: docs/usage.md, "Expected behaviour" / "iCalendar (.ics) trust rules".
import test from "node:test";
import assert from "node:assert/strict";
import { IcsParserSerializer } from "../../system-ui-server/src/server/calendar/IcsParserSerializer.js";

const INJECT = "x\r\nATTENDEE:mailto:victim@example.invalid\r\nBEGIN:VEVENT";

test("no exported field can add lines or properties", () => {
  const ics = IcsParserSerializer.serializeIcs([{
    id: "e1", title: `T${INJECT}`, description: `D\rX-INJECTED:1`, location: "L", allDay: false,
    startAtUtc: "2031-03-14T09:00:00.000Z", endAtUtc: "2031-03-14T10:00:00.000Z",
    recurrence: { rrule: [`RRULE:FREQ=WEEKLY${INJECT}`] }, organizerEmail: `o@example.invalid${INJECT}`, organizerName: 'Boss"; X-EVIL=1',
    attendees: [{ email: `a@example.invalid${INJECT}`, displayName: 'Guest":mailto:evil@example.invalid;X="' }],
    conference: { joinUrl: `https://meet.example.invalid/x${INJECT}` }
  }], { name: `Team${INJECT}`, timezone: `UTC${INJECT}` });
  const lines = ics.split("\r\n");
  assert.equal(lines.filter(line => line === "BEGIN:VEVENT").length, 1, "one event only");
  assert.equal(lines.filter(line => line.startsWith("ATTENDEE")).length, 1, "only the real guest");
  assert.ok(!lines.some(line => line.startsWith("X-INJECTED")));
  assert.ok(!/\r(?!\n)/u.test(ics) && !/(?<!\r)\n/u.test(ics), "no bare CR or LF inside a line");
  const attendee = lines.find(line => line.startsWith("ATTENDEE"));
  assert.equal((attendee.match(/"/gu) || []).length, 2, "the guest name stays inside its quoted value");
});

test("skipped instances are exported as EXDATE and stay skipped after import", () => {
  const ics = IcsParserSerializer.serializeIcs([
    { id: "s1", title: "Timed", allDay: false, startAtUtc: "2031-03-14T09:00:00.000Z", endAtUtc: "2031-03-14T10:00:00.000Z", recurrence: { rrule: ["RRULE:FREQ=WEEKLY;COUNT=3"], exdate: ["2031-03-21T09:00:00.000Z"] } },
    { id: "s2", title: "AllDay", allDay: true, startDate: "2031-03-14", endDate: "2031-03-14", recurrence: { rrule: ["RRULE:FREQ=DAILY;COUNT=3"], exdate: ["2031-03-15"] } }
  ], {});
  assert.match(ics, /EXDATE:20310321T090000Z/u);
  assert.match(ics, /EXDATE;VALUE=DATE:20310315/u);
  const [timed, allDay] = IcsParserSerializer.parseIcs(ics);
  assert.deepEqual(timed.recurrence.exdate, ["2031-03-21T09:00:00.000Z"]);
  assert.deepEqual(allDay.recurrence.exdate, ["2031-03-15"]);
});
