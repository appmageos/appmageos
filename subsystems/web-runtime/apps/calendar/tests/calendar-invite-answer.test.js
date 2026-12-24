// Spec: docs/usage.md, "Answering an invitation". The real Google provider; its HTTP calls go to a local fake that, as Google
// does, replaces the guest list as a whole and refuses a change made to an older version of the event.
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { CalendarStorage } from "../../system-ui-server/src/server/calendar/CalendarStorage.js";
import assert from "node:assert/strict";
import GoogleProvider from "../../system-ui-server/src/server/accounts/providers/GoogleProvider.js";

const host = { email: "host@example.org", organizer: true, responseStatus: "accepted" };
const me = { email: "me@example.org", self: true, responseStatus: "needsAction", comment: "may be late" };
const ann = { email: "ann@example.org", responseStatus: "tentative", additionalGuests: 1 };

function google(event) {
  const provider = new GoogleProvider(), sent = [];
  const account = { event: { id: "g", start: { date: "2031-03-14" }, end: { date: "2031-03-15" }, etag: "1", ...event }, beforePatch: null };
  provider._httpGet = async () => structuredClone(account.event);
  provider._httpPatch = async (_address, body, _type, _token, headers = {}) => {
    account.beforePatch?.();
    if (headers["If-Match"] && headers["If-Match"] !== account.event.etag) throw Object.assign(new Error("Precondition Failed"), { status: 412 });
    const change = JSON.parse(body);
    sent.push(change);
    if (change.attendeesOmitted) return account.event;
    account.event = { ...account.event, ...change, etag: `${Number(account.event.etag) + 1}` };
    return structuredClone(account.event);
  };
  return { provider, account, sent, answer: (response) => provider.respondCalendarEvent({ accessToken: "made-up", email: "me@example.org" }, "c", "g", response) };
}

test("an answer changes this person's answer and no other guest", async () => {
  const { account, answer } = google({ attendees: [host, me, ann] });
  await answer("accepted");
  assert.deepEqual(account.event.attendees, [host, { ...me, responseStatus: "accepted" }, ann]);
});

test("a guest who answers at the same moment keeps that answer", async () => {
  const { account, answer } = google({ attendees: [host, me, ann] });
  account.beforePatch = () => {
    account.beforePatch = null;
    account.event = { ...account.event, etag: "5", attendees: [host, me, { ...ann, responseStatus: "declined" }] };
  };
  await answer("tentative");
  assert.deepEqual(account.event.attendees.map((guest) => guest.responseStatus), ["accepted", "tentative", "declined"]);
});

test("a guest list this person can't see in full is never sent as if it were all of it", async () => {
  for (const hidden of [{ attendeesOmitted: true }, { guestsCanSeeOtherGuests: false }]) {
    const { sent, answer } = google({ attendees: [me], ...hidden });
    await answer("declined");
    assert.deepEqual(sent, [{ attendeesOmitted: true, attendees: [{ ...me, responseStatus: "declined" }] }]);
  }
});

test("an account that isn't a guest changes nothing", async () => {
  const { sent, answer } = google({ attendees: [host, ann] });
  await assert.rejects(answer("accepted"), /not a guest/u);
  assert.deepEqual(sent, []);
});

test("changing an event keeps the answers of the guests who stay on it", async (t) => {
  const { provider, account } = google({ attendees: [host, me, ann] });
  const form = [{ email: "host@example.org" }, { email: "ME@example.org" }, { email: "new@example.org" }]; // as the editor sends it
  await provider.updateCalendarEvent({ accessToken: "made-up" }, "c", "g", { title: "Moved", attendees: form });
  assert.deepEqual(account.event.attendees, [host, me, { email: "new@example.org", optional: false, responseStatus: "needsAction" }]);
  assert.equal(account.event.summary, "Moved");

  const directory = await mkdtemp(path.join(os.tmpdir(), "appmage-guests-"));
  const storage = new CalendarStorage({ baseDir: directory });
  t.after(async () => { await storage.db.close(); await rm(directory, { recursive: true, force: true }); });
  await storage.init();
  const { id: calendarId } = await storage.ensureDefaultLocalCalendar();
  const { id } = await storage.createEvent({ calendarId, title: "Lunch", startAtUtc: "2031-03-14T09:00:00.000Z", endAtUtc: "2031-03-14T10:00:00.000Z",
    attendees: [{ email: "me@example.org", isSelf: true, responseStatus: "accepted" }, { email: "ann@example.org", responseStatus: "declined" }] });
  await storage.updateEvent(id, { attendees: [{ email: "me@example.org" }, { email: "ann@example.org", displayName: "Ann" }, { email: "new@example.org" }] });
  const kept = Object.fromEntries((await storage.getEvent(id)).attendees.map((guest) => [guest.email, [guest.displayName, guest.isSelf, guest.responseStatus]]));
  assert.deepEqual(kept, { "me@example.org": [null, true, "accepted"], "ann@example.org": ["Ann", false, "declined"], "new@example.org": [null, false, "needs_action"] });
});

test("a guest who hasn't answered is sent in Google's own word", () => {
  assert.equal(new GoogleProvider()._canonicalToGoogleEvent({ attendees: [{ email: "ann@example.org", responseStatus: "needs_action" }] }).attendees[0].responseStatus, "needsAction");
});
