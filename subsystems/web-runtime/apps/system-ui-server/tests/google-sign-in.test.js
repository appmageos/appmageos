// When Google's answer means a refused sign-in: its status says so, never its words. The real provider; only its requests are answered here.
import { test } from "node:test";
import assert from "node:assert/strict";
import GoogleProvider from "../src/server/accounts/providers/GoogleProvider.js";
import { providerAnswerError } from "../src/server/accounts/accountFailure.js";

const EVENT = { id: "e1", etag: "1", status: "confirmed", summary: "Plan", start: { date: "2031-01-05" }, end: { date: "2031-01-06" }, attendees: [{ email: "me@example.test", self: true }] };
const PERSON = { resourceName: "people/c1", etag: "1", names: [{ givenName: "Ada" }], metadata: { sources: [{ type: "CONTACT", id: "1" }] } };

/** Every call that Calendar and Contacts make with a sign-in. */
const CALLS = {
  "calendars": (p, c, r) => p.fetchCalendars(c, r),
  "events": (p, c, r) => p.fetchCalendarEvents(c, "cal", null, r),
  "create an event": (p, c, r) => p.createCalendarEvent(c, "cal", { id: "e1", title: "Plan", isAllDay: true, startDate: "2031-01-05", endDate: "2031-01-05" }, r),
  "change an event": (p, c, r) => p.updateCalendarEvent(c, "cal", "e1", { title: "Plan 2" }, "event", r),
  "delete an event": (p, c, r) => p.deleteCalendarEvent(c, "cal", "e1", r),
  "answer an invitation": (p, c, r) => p.respondCalendarEvent(c, "cal", "e1", "accepted", r),
  "contacts": (p, c, r) => p.fetchContacts(c, null, r)
};

/** The provider with its requests answered by `refuse(token)` (an error, or nothing: it is taken). `steps`: what happened, in order. */
function google(refuse) {
  const provider = new GoogleProvider(), steps = [];
  const request = (method) => async (address, ...rest) => {
    const token = rest.at(method === "GET" || method === "DELETE" ? 0 : 2), url = String(address);
    steps.push(`${method} ${token}`);
    const error = refuse(token, url);
    if (error) throw error;
    if (url.includes("calendarList")) return { items: [] };
    if (/\/(?:events|instances)\?/u.test(url) && method === "GET") return { items: [EVENT], nextSyncToken: "s" };
    if (url.includes("people")) return url.includes("connections") || url.includes("otherContacts") ? { connections: [PERSON], otherContacts: [], nextSyncToken: "s", totalSize: 0 } : PERSON;
    return EVENT;
  };
  Object.assign(provider, { _httpGet: request("GET"), _httpPost: request("POST"), _httpPatch: request("PATCH"), _httpDelete: request("DELETE") });
  provider.refreshToken = async (_account, credentials) => {
    if (!credentials.refreshToken) throw new Error("No Google refresh token available");
    steps.push("renew");
    return { ...credentials, accessToken: "new" };
  };
  return { provider, steps };
}
const renewed = (steps) => async () => { steps.push("kept"); };

for (const [name, call] of Object.entries(CALLS)) {
  test(`${name}: another error with "401" in its words is no refused sign-in, and nothing is asked twice`, async () => {
    for (const [status, message] of [[500, "Request 8401 failed"], [400, "invalid authentication scope 401x"], [404, "No event 2b401c"]]) {
      const { provider, steps } = google(() => providerAnswerError(status, { error: { message } }));
      await call(provider, { accessToken: "old", refreshToken: "r" }, renewed(steps)).catch(() => {});
      assert.ok(!steps.includes("renew"), `${status}: ${steps}`);
      assert.ok(steps.filter((s) => /POST|PATCH|DELETE/u.test(s)).length <= 1, `${status}: ${steps}`);
    }
  });

  test(`${name}: a refused sign-in is renewed once, whatever it says, and kept before it is used`, async () => {
    const { provider, steps } = google((token) => (token === "old" ? providerAnswerError(401, { error: { message: "Please sign in" } }) : null));
    await call(provider, { accessToken: "old", refreshToken: "r" }, renewed(steps));
    assert.deepEqual([steps.slice(1, 3), steps.filter((s) => s === "renew").length], [["renew", "kept"], 1]);
    assert.ok(steps.slice(3).length && steps.slice(3).every((s) => s.endsWith(" new")), String(steps));
  });

  test(`${name}: without the means to renew the refusal itself comes back; without a token it is renewed first`, async () => {
    const refused = google(() => providerAnswerError(401, { error: { message: "Please sign in" } }));
    await assert.rejects(call(refused.provider, { accessToken: "old" }, renewed(refused.steps)), (error) => error.status === 401);
    const { provider, steps } = google(() => null);
    await call(provider, { refreshToken: "r" }, renewed(steps));
    assert.deepEqual(steps.slice(0, 2), ["renew", "kept"]);
  });
}

test("events: only 410 means that the mark is too old; an expired sign-in starts no full read", async () => {
  const urls = [];
  const { provider } = google((_token, url) => { urls.push(url); return url.includes("syncToken") ? providerAnswerError(403, { error: { message: "The session has expired (410)" } }) : null; });
  await assert.rejects(provider.fetchCalendarEvents({ accessToken: "old" }, "cal", "mark"), (error) => error.status === 403);
  assert.equal(urls.length, 1);
  const old = google((_token, url) => (url.includes("syncToken") ? providerAnswerError(410, { error: { message: "Gone" } }) : null));
  assert.equal((await old.provider.fetchCalendarEvents({ accessToken: "old" }, "cal", "mark")).isFullResync, true);
});
