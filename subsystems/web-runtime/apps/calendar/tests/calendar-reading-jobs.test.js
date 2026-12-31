// What other apps and the Assistant ask Calendar about: calendars, the next events, the meetings with a contact, busy times.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import UnifiedCalendarService from "../../system-ui-server/src/server/services/UnifiedCalendarService.js";

test("calendars are listed, read and changed; the next events and the meetings with a contact are found", async (t) => {
  const baseDir = await mkdtemp(path.join(os.tmpdir(), "calendar-reading-"));
  const people = { "contact-ann": { emails: ["old@people.test", { value: "Ann@People.test" }] }, "contact-bob": { emails: [] } };
  const contacts = { getContact: async (id) => people[id] || null };
  const service = new UnifiedCalendarService({ io: { emit() {}, on() {} }, getService: async (name) => name === "UnifiedContactsService" ? contacts : null }, { baseDir });
  t.after(async () => { await service.storage.db.close(); await rm(baseDir, { recursive: true, force: true }); });
  await service.storage.init();
  const { id } = await service.createCalendar({ name: "Club", color: "#10b981" });
  assert.equal((await service.listCalendars()).filter((c) => c.id === id).length, 1);
  await service.updateCalendar(id, { name: "Chess club", color: "#ef4444" });
  assert.deepEqual([(await service.getCalendar(id)).name, (await service.getCalendar(id)).color], ["Chess club", "#ef4444"]);

  const day = (days) => new Date(Date.now() + days * 86_400_000), hour = (date) => new Date(date.getTime() + 3_600_000);
  const event = (title, at, attendees = []) => service.createEvent({ calendarId: id, title, startAtUtc: at.toISOString(), endAtUtc: hour(at).toISOString(), attendees, reminders: [], notifyAttendees: "none" });
  const guest = [{ email: "ann@people.test" }];
  await event("Before", day(-3), guest);
  const later = await event("Later", day(9), guest), next = await event("Next", day(2)), soon = await event("Soon", day(4), guest);
  const calendarIds = [id], ids = (list) => list.map((item) => item.id);
  assert.deepEqual(ids(await service.getUpcoming({ calendarIds })), [next.id, soon.id, later.id]);
  assert.deepEqual(ids(await service.getUpcoming({ calendarIds, from: day(3).toISOString(), limit: 1 })), [soon.id]);
  assert.deepEqual(ids(await service.getUpcomingForContact("contact-ann")), [soon.id, later.id]);
  const both = await service.getUpcomingForContacts(["contact-ann", "contact-bob", "nobody"], 1);
  assert.deepEqual([ids(both["contact-ann"]), both["contact-bob"], both.nobody], [[soon.id], [], []]);
  await service.updateCalendar(id, { isVisible: false });
  assert.deepEqual([await service.getUpcomingForContact("contact-ann"), await service.getUpcoming({ calendarIds })], [[], []], "a hidden calendar says nothing");
  const without = new UnifiedCalendarService({ io: { emit() {}, on() {} } }, { baseDir });
  await assert.rejects(without.getUpcomingForContact("contact-ann"), { code: "CONTACTS_UNAVAILABLE" });
  await service.deleteCalendar(id);
  assert.equal(await service.getEvent(next.id), null);
});
