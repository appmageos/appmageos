// Spec: docs/usage.md, "Answering an invitation". Real service, SQLite and Google provider; HTTP goes to a local fake.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import UnifiedCalendarService from "../../system-ui-server/src/server/services/UnifiedCalendarService.js";
import GoogleProvider from "../../system-ui-server/src/server/accounts/providers/GoogleProvider.js";
import { asksForAnswer } from "../src/client/guest-mail.js";

test("an answer leaves the other guests on the event", async () => {
  const google = new GoogleProvider(), sent = [];
  const guests = [{ email: "host@example.org", organizer: true, responseStatus: "accepted" }, { email: "me@example.org", self: true, responseStatus: "needsAction", comment: "late" }, { email: "ann@example.org", responseStatus: "tentative" }];
  google._httpGet = async () => ({ id: "g", attendees: guests });
  google._httpPatch = async (_address, body) => { sent.push(JSON.parse(body)); return { id: "g", start: { date: "2031-03-14" }, end: { date: "2031-03-15" }, ...JSON.parse(body) }; };
  await google.respondCalendarEvent({ accessToken: "made-up" }, "c", "g", "accepted");
  assert.deepEqual(sent, [{ attendees: [guests[0], { ...guests[1], responseStatus: "accepted" }, guests[2]] }]);
});

test("one day of a repeating event answers for the series", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "appmage-answers-"));
  const service = new UnifiedCalendarService({ io: { emit() {}, on() {} } }, { baseDir: directory });
  t.after(async () => { await service.storage.db.close(); await rm(directory, { recursive: true, force: true }); });
  await service.storage.init();
  const { id: calendarId } = await service.storage.ensureDefaultLocalCalendar();
  await service.createEvent({ calendarId, title: "Class", startAtUtc: "2031-03-14T09:00:00.000Z", endAtUtc: "2031-03-14T10:00:00.000Z", recurrence: { rrule: ["RRULE:FREQ=DAILY;COUNT=3"] },
    attendees: [{ email: "me@example.org", isSelf: true, responseStatus: "needs_action" }, { email: "host@example.org", isOrganizer: true }] });
  const days = async () => service.getOccurrences({ start: "2031-03-14T00:00:00Z", end: "2031-03-18T00:00:00Z" });
  await service.respondToEvent((await days())[1].id, "declined");
  assert.deepEqual((await days()).map((day) => day.userResponse), ["declined", "declined", "declined"]);
});

test("only an invitation asks", () => {
  const me = { email: "me@example.org", isSelf: true }, ann = { email: "ann@example.org" };
  assert.deepEqual([{}, { attendees: [] }, { attendees: [{ ...me, isOrganizer: true }, ann] }, { attendees: [me, ann] }].map(asksForAnswer), [false, false, false, true]);
});
