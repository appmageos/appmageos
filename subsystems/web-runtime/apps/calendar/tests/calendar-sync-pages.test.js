// Spec: docs/usage.md, "Synchronization honesty". The real Google provider and service; its HTTP calls go to a local fake.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import UnifiedCalendarService from "../../system-ui-server/src/server/services/UnifiedCalendarService.js";
import GoogleProvider from "../../system-ui-server/src/server/accounts/providers/GoogleProvider.js";

const event = (n) => ({ id: `e${n}`, summary: `Event ${n}`, start: { dateTime: "2031-01-10T09:00:00Z" }, end: { dateTime: "2031-01-10T10:00:00Z" } });

/** Answers as Google does: pages of two, a page token only for the question it came from, 410 for an old sync token. */
function google(state) {
  const provider = new GoogleProvider();
  provider._httpGet = async (address) => {
    const query = new URL(address).searchParams, sync = query.get("syncToken"), page = query.get("pageToken");
    state.asked.push([sync, page]);
    const refuse = (status, message) => { throw Object.assign(new Error(message), { status }); };
    if (sync && !state.changes[sync]) refuse(state.unknown.has(sync) ? 410 : 400, state.unknown.has(sync) ? "Sync token is no longer valid" : "Invalid sync token value.");
    if (state.wrong) return state.wrong;
    const list = sync ? state.changes[sync] : state.events;
    const at = page ? Number(page.replace(`${sync || "all"}-`, "")) : 0;
    if (!Number.isInteger(at)) refuse(400, "Invalid page token");
    return { items: list.slice(at, at + 2), ...(at + 2 < list.length ? { nextPageToken: `${sync || "all"}-${at + 2}` } : { nextSyncToken: state.next }) };
  };
  return provider;
}

async function fixture(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "appmage-sync-pages-"));
  const service = new UnifiedCalendarService({ io: { emit() {}, on() {} } }, { baseDir: directory });
  t.after(async () => { await service.storage.db.close(); await rm(directory, { recursive: true, force: true }); });
  await service.storage.init();
  const { id } = await service.storage.createCalendar({ name: "Work", providerType: "google", accountId: "a", providerCalendarId: "work@example.test" });
  const state = { events: [1, 2, 3, 4, 5].map(event), changes: {}, unknown: new Set(), next: "s1", asked: [] };
  const provider = google(state);
  return { state, sync: async () => service._syncCalendarEvents({ id: "a" }, provider, await service.storage.getCalendar(id), { accessToken: "made-up" }, null),
    token: async () => (await service.storage.getCalendar(id)).stableSyncToken,
    titles: async () => (await service.getOccurrences({ start: "2031-01-01", end: "2031-02-01" })).map((item) => item.title).sort() };
}

test("a calendar longer than one page is read to the end, the first time and for later changes", async (t) => {
  const f = await fixture(t);
  await f.sync();
  assert.equal((await f.titles()).length, 5);
  assert.equal(await f.token(), "s1");
  assert.deepEqual(f.state.asked, [[null, null], [null, "all-2"], [null, "all-4"]]);
  f.state.changes.s1 = [{ ...event(1), summary: "Changed" }, { id: "e2", status: "cancelled" }, event(6)];
  f.state.next = "s2";
  await f.sync();
  assert.deepEqual(await f.titles(), ["Changed", "Event 3", "Event 4", "Event 5", "Event 6"]);
  assert.equal(await f.token(), "s2");
});

test("when the account no longer knows how far it was read, all of it is read again and what is gone there goes here", async (t) => {
  const f = await fixture(t);
  await f.sync();
  f.state.unknown.add("s1");
  f.state.events = [2, 3, 4, 5, 6].map(event);
  f.state.next = "s9";
  await f.sync();
  assert.deepEqual(await f.titles(), ["Event 2", "Event 3", "Event 4", "Event 5", "Event 6"]);
  assert.equal(await f.token(), "s9");
});

test("an answer without its list, or that doesn't say how it goes on, deletes nothing and is asked again", async (t) => {
  const f = await fixture(t);
  await f.sync();
  const all = await f.titles();
  f.state.unknown.add("s1"); // all of it is read again
  for (const wrong of [{}, { nextSyncToken: "s2" }, { items: null, nextSyncToken: "s2" }, { items: [] }, { error: "try later" }]) {
    f.state.wrong = wrong;
    await assert.rejects(f.sync(), { code: "INCOMPLETE_ANSWER" }, JSON.stringify(wrong));
    assert.deepEqual([await f.titles(), await f.token()], [all, "s1"], JSON.stringify(wrong));
  }
});
