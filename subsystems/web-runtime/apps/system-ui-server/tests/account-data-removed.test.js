// When a person removes an account, what is here of it goes too, in every app (accounts/AccountData.js; sync-never-deletes-by-mistake.md,
// "When an account is removed"). An account that is only missing, or can't be read, never takes anything along.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { CalendarStorage } from "../src/server/calendar/CalendarStorage.js";
import { accountProviderRegistry } from "../src/server/accounts/AccountProviderRegistry.js";
import { ACCOUNT_DATA } from "../src/server/accounts/AccountData.js";
import UnifiedCalendarService from "../src/server/services/UnifiedCalendarService.js";
import { runAsAgent } from "../src/server/helpers/agent-actor.js";
import UserAccountService from "../src/server/services/UserAccountService.js";
import { ContactsStorage } from "../src/server/contacts/ContactsStorage.js";
import UnifiedContactsService from "../src/server/services/UnifiedContactsService.js";

const quiet = { info() {}, warn() {}, error() {}, debug() {} };
const when = { startAtUtc: "2030-03-02T09:00:00.000Z", endAtUtc: "2030-03-02T10:00:00.000Z" };
const entry = (id) => ({ id, providerId: "google", label: id, username: `${id}@example.test`, scope: "user", ownerId: "me", services: { calendar: { enabled: true } } });
const NOTE = "online_accounts_removals.json";

/** The real account and calendar services on files of the test; `google` counts every call to the account. */
async function computer(t, { accounts = [entry("acc_1"), entry("acc_2")] } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "account-data-")), list = path.join(dir, "online_accounts.json"), services = {}, calls = [];
  const google = accountProviderRegistry.getProvider("google"), before = {};
  for (const name of ["createCalendarEvent", "updateCalendarEvent", "deleteCalendarEvent", "fetchCalendars", "revoke", "verifyConnection"]) {
    before[name] = Object.getOwnPropertyDescriptor(google, name);
    google[name] = async (...args) => { calls.push(name); return services.google?.[name]?.(...args) ?? ({ fetchCalendars: [], verifyConnection: { healthy: true, services: {} } }[name] ?? null); };
  }
  before.fetchCalendarEvent = Object.getOwnPropertyDescriptor(google, "fetchCalendarEvent");
  google.fetchCalendarEvent = undefined; // an upload doesn't compare first
  if (accounts) await writeFile(list, JSON.stringify({ accounts, removed: [] }));
  const app = { io: { emit() {}, on() {} }, getService: async (name) => services[name] ?? null };
  const pc = { dir, list, services, calls, note: () => readFile(path.join(dir, NOTE), "utf8").then(JSON.parse, () => []) };
  pc.start = async () => {
    const users = new UserAccountService(app);
    Object.assign(users, { log: quiet, accountsPath: list, _getAuthenticatedUser: () => ({ username: "me", uid: process.getuid() }), _getCurrentOwnerId: () => "me", _getCurrentOwnerUid: () => process.getuid(), getCredentials: async () => ({ accessToken: "t" }), removeCredentials: async () => true });
    await users._loadAccounts();
    if (services.UnifiedCalendarService) await services.UnifiedCalendarService.onServerStop();
    const calendar = new UnifiedCalendarService(app);
    calendar.log = quiet; calendar.storage = new CalendarStorage({ baseDir: path.join(dir, "calendar") }); calendar.losses.storage = calendar.storage;
    await calendar.initialize();
    Object.assign(services, { UserAccountService: users, UnifiedCalendarService: calendar });
    return { users, calendar, storage: calendar.storage };
  };
  t.after(async () => {
    await services.UnifiedCalendarService?.onServerStop();
    for (const [name, own] of Object.entries(before)) { if (own) Object.defineProperty(google, name, own); else delete google[name]; }
    await rm(dir, { recursive: true, force: true });
  });
  return pc;
}
/** One calendar of the account with a meeting with guests and one changed here; `waiting`: that change was never sent. */
async function fill(storage, accountId, { waiting = true } = {}) {
  const calendar = await storage.createCalendar({ name: `Work ${accountId}`, accountId, providerType: "google", providerCalendarId: `c-${accountId}` });
  const meeting = await storage.createEvent({ calendarId: calendar.id, providerEventId: `m-${accountId}`, title: `Meeting ${accountId}`, attendees: [{ email: "guest@example.test" }], ...when });
  const mine = await storage.createEvent({ calendarId: calendar.id, providerEventId: `n-${accountId}`, title: `Mine ${accountId}`, ...when });
  if (waiting) await storage.enqueueMutation({ eventId: mine.id, calendarId: calendar.id, operation: "update", payload: { title: "x" } });
  return { calendar, meeting, mine };
}
const TABLES = ["calendars", "events", "event_attendees", "calendar_mutations", "calendar_conflicts", "events_fts"];
const rows = async (storage) => Object.fromEntries(await Promise.all(TABLES.map(async (table) => [table, (await storage.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get([])).n])));
const names = async (storage) => (await storage.getCalendars()).map((calendar) => calendar.name).sort();

test("removing an account takes its calendars, events and waiting changes along; other accounts, local calendars and the account itself stay", async (t) => {
  const pc = await computer(t), { users, calendar, storage } = await pc.start();
  const local = (await storage.getCalendars())[0], own = await storage.createEvent({ calendarId: local.id, title: "Local", ...when });
  await fill(storage, "acc_2");
  const alone = await rows(storage);
  const { meeting } = await fill(storage, "acc_1");
  await assert.rejects(users.removeAccount("acc_1"), (error) => error.code === "UNSENT_CHANGES" && error.unsent.count === 1 && error.unsent.apps.Calendar === 1);
  assert.equal(users.accountState("acc_1"), "here");
  assert.ok(await storage.getEvent(meeting.id), "nothing went before the yes");
  assert.deepEqual(await users.removeAccount("acc_1", { loseUnsent: 1 }), { success: true, dependenciesAffected: 0 });
  assert.deepEqual(await rows(storage), alone);
  assert.ok(await storage.getEvent(own.id));
  assert.deepEqual((await calendar.searchEvents("Meeting")).map((event) => event.title), ["Meeting acc_2"]);
  assert.deepEqual(pc.calls, ["revoke"], "nothing is sent to the account, so no guest hears of it");
  assert.deepEqual(await pc.note(), []);
});

test("more changes than the person agreed to lose: asked again", async (t) => {
  const pc = await computer(t), { users, storage } = await pc.start(), { calendar, meeting } = await fill(storage, "acc_1");
  await storage.enqueueMutation({ eventId: meeting.id, calendarId: calendar.id, operation: "delete", payload: {} });
  await assert.rejects(users.removeAccount("acc_1", { loseUnsent: 1, force: true }), { code: "UNSENT_CHANGES" });
  await users.removeAccount("acc_1", { loseUnsent: 2 });
  assert.equal(users.accountState("acc_1"), "removed");
});

test("an account that can't be signed in to is removed on the person's yes; the Assistant can't give that yes", async (t) => {
  const pc = await computer(t), { users, storage } = await pc.start(); await fill(storage, "acc_1");
  assert.deepEqual(await users.removalOf("acc_1"), { unsent: { count: 1, apps: { Calendar: 1 }, unknown: [] }, canSend: true });
  // The list still says "connected": what counts is whether the server answers now.
  pc.services.google = { verifyConnection: () => { throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }); } };
  assert.deepEqual([(await users.removalOf("acc_1")).canSend, users._accounts.get("acc_1").health], [false, "connected"]);
  pc.services.google = { verifyConnection: () => ({ healthy: false, status: "action_required", services: {} }) }; users.getCredentials = async () => null;
  assert.equal((await users.removalOf("acc_1")).canSend, false);
  for (const loseUnsent of [1, "unknown"]) await assert.rejects(runAsAgent(() => users.removeAccount("acc_1", { loseUnsent })), { code: "HUMAN_ONLY" });
  await assert.rejects(runAsAgent(() => users.removeAccount("acc_1")), { code: "UNSENT_CHANGES" });
  assert.equal(users.accountState("acc_1"), "here");
  await users.removeAccount("acc_1", { loseUnsent: 1 });
  assert.equal(users.accountState("acc_1"), "removed");
});

test("when Calendar can't say what waits, only a yes to exactly that removes the account, and the next start removes the data", async (t) => {
  const pc = await computer(t), { users, storage } = await pc.start();
  await fill(storage, "acc_1");
  const read = storage.getCalendars; storage.getCalendars = async () => { throw new Error("EIO"); };
  await assert.rejects(users.removeAccount("acc_1", { loseUnsent: 1 }), (error) => error.code === "UNSENT_CHANGES" && error.unsent.unknown.includes("Calendar"));
  assert.deepEqual((await users.removeAccount("acc_1", { loseUnsent: "unknown" })).finishesLater, ["Calendar"]);
  storage.getCalendars = read;
  assert.deepEqual([await pc.note(), (await names(storage)).includes("Work acc_1")], [["acc_1"], true]);
  const next = await pc.start(); await next.users._finishRemovals();
  assert.deepEqual([await pc.note(), (await names(next.storage)).includes("Work acc_1")], [[], false]);
});

test("a removal noted but not carried out removes nothing, nor does a list that is empty, damaged or not there", async (t) => {
  for (const [label, text] of [["still in the list", JSON.stringify({ accounts: [entry("acc_1")], removed: [] })], ["empty file", ""], ["damaged", '{"accounts":[{"id"'], ["empty list, nobody removed anything", JSON.stringify({ accounts: [], removed: [] })], ["no file", null]]) {
    const pc = await computer(t, { accounts: null });
    if (text !== null) await writeFile(pc.list, text);
    await writeFile(path.join(pc.dir, NOTE), JSON.stringify(["acc_1"]));
    const { users, calendar, storage } = await pc.start(); await fill(storage, "acc_1");
    await users._finishRemovals();
    assert.ok((await names(storage)).includes("Work acc_1"), label);
    assert.equal((await rows(storage)).calendar_mutations, 1, label);
    assert.deepEqual(await calendar.listSyncQuestions(), [], label);
  }
});

test("a signed-out account, a locked keyring and a paused account take nothing along", async (t) => {
  const pc = await computer(t), { users, calendar, storage } = await pc.start(); await fill(storage, "acc_1");
  const before = await rows(storage);
  for (const change of [() => { users.getCredentials = async () => null; }, () => { users.getCredentials = async () => { throw new Error("The keyring is locked"); }; }, () => { users._accounts.get("acc_1").paused = true; }]) {
    change(); await calendar.syncAllAccounts().catch(() => {}); await users._finishRemovals();
    assert.deepEqual(await rows(storage), before);
  }
});

test("once the removal is done nothing is sent any more: a change on its way is waited for, the next one doesn't start, and a server that hangs doesn't block", async (t) => {
  for (const hangs of [false, true]) {
    const pc = await computer(t), { users, calendar, storage } = await pc.start(), { calendar: work, meeting } = await fill(storage, "acc_1");
    await storage.enqueueMutation({ eventId: meeting.id, calendarId: work.id, operation: "update", payload: { title: "y" } });
    let arrive, sent = 0; const started = new Promise((resolve) => { pc.services.google = { updateCalendarEvent: () => { sent++; resolve(); return new Promise((give) => { arrive = () => give({ providerEtag: "2" }); }); } }; });
    calendar.uploadPatienceMs = hangs ? 50 : 10_000;
    const upload = calendar._processMutationQueue(); await started;
    let done = false; const removal = users.removeAccount("acc_1", { loseUnsent: 2 }).then((answer) => { done = true; return answer; });
    while (users.accountState("acc_1") === "here") await new Promise((resolve) => setTimeout(resolve, 5));
    if (!hangs) { await new Promise((resolve) => setTimeout(resolve, 100)); assert.equal(done, false, "the removal is called done while a change is on its way"); arrive(); }
    assert.equal((await removal).finishesLater, undefined);
    if (hangs) arrive();
    await upload;
    assert.equal(sent, 1);
    assert.deepEqual([(await rows(storage)).calendar_mutations, (await names(storage)).includes("Work acc_1")], [0, false]);
  }
});

test("a sign-in renewed by a call that was still running isn't written back after the removal; adding the account again keeps it", async (t) => {
  const pc = await computer(t), secrets = new Map(), item = "account_acc_1"; let writing = null;
  pc.services.KeyringService = { keyringDir: pc.dir, saveSecret: async ({ item: { id, secret } }) => { await writing; secrets.set(id, secret); }, deleteSecret: async ({ itemId }) => { secrets.delete(itemId); return { success: true }; } };
  const { users } = await pc.start(); delete users.getCredentials; delete users.removeCredentials;
  await users.storeCredentials("acc_1", { accessToken: "first" });
  assert.ok(secrets.has(item));
  let go; writing = new Promise((resolve) => { go = resolve; });
  const half = users.storeCredentials("acc_1", { accessToken: "during" }); // being written while the person removes the account
  const removal = users.removeAccount("acc_1");
  while (users.accountState("acc_1") === "here") await new Promise((resolve) => setTimeout(resolve, 5));
  go(); await Promise.all([half, removal]); writing = null;
  assert.equal(secrets.has(item), false, "written back by the call that was half done");
  await users.storeCredentials("acc_1", { accessToken: "after" });
  assert.deepEqual([secrets.has(item), await users.getCredentials("acc_1")], [false, null], "written back after the removal");
  await users.addAccount({ ...entry("acc_1"), credentials: { accessToken: "again" } });
  await users.storeCredentials("acc_1", { accessToken: "renewed" });
  assert.match(secrets.get(item), /renewed/u);
});

test("a keyring that refuses: the removal says the sign-in is still here, and the next start deletes it, once the keyring is open", async (t) => {
  const pc = await computer(t), item = "account_acc_1", secrets = new Map([[item, "x"]]); let refuse = true, opened = false;
  pc.services.KeyringService = { keyringDir: pc.dir, initKeyrings: async () => { opened = true; },
    deleteSecret: async ({ itemId }) => { if (refuse || !opened) return { success: false, code: "KEYRING_LOCKED", error: "Locked" }; secrets.delete(itemId); return { success: true }; } };
  const { users } = await pc.start(); delete users.removeCredentials;
  assert.deepEqual((await users.removeAccount("acc_1")).finishesLater, ["Sign-in"]);
  assert.deepEqual([secrets.has(item), await pc.note()], [true, ["acc_1"]]);
  refuse = false; opened = false;
  const next = await pc.start(); delete next.users.removeCredentials;
  await next.users._finishRemovals();
  assert.deepEqual([secrets.has(item), await pc.note(), opened], [false, [], true]);
});

test("the account comes back with the same id while its removal still runs, or was cut off: its sign-in and calendars stay, the old ones are gone", async (t) => {
  for (const cutOff of [false, true]) {
    const pc = await computer(t), item = "account_acc_1", secrets = new Map(); let wait = null;
    pc.services.KeyringService = { keyringDir: pc.dir, saveSecret: async ({ item: { id, secret } }) => { secrets.set(id, secret); return { success: true }; }, deleteSecret: async ({ itemId }) => { await wait; secrets.delete(itemId); return { success: true }; } };
    let { users, calendar, storage } = await pc.start(); delete users.removeCredentials;
    await fill(storage, "acc_1");
    let go, removal; const forget = calendar.forgetAccount;
    if (cutOff) { calendar.forgetAccount = async () => { throw new Error("EIO"); }; await users.removeAccount("acc_1", { loseUnsent: 1 }); calendar.forgetAccount = forget; }
    else { wait = new Promise((resolve) => { go = resolve; }); removal = users.removeAccount("acc_1", { loseUnsent: 1 }); while (users.accountState("acc_1") === "here") await new Promise((resolve) => setTimeout(resolve, 5)); }
    const back = users.addAccount({ ...entry("acc_1"), credentials: { accessToken: "new" } }).then(() => storage.createCalendar({ name: "Back", accountId: "acc_1", providerType: "google", providerCalendarId: "back" }));
    if (!cutOff) { await new Promise((resolve) => setTimeout(resolve, 100)); go(); wait = null; await removal; }
    await back; await users._finishRemovals();
    assert.match(secrets.get(item) || "", /new/u, "the new sign-in went with the old account");
    assert.deepEqual([(await names(storage)).includes("Back"), (await names(storage)).includes("Work acc_1"), (await rows(storage)).calendar_mutations, users.accountState("acc_1"), await pc.note()], [true, false, 0, "here", []]);
  }
});

test("a sync that is running brings nothing of the account back", async (t) => {
  const pc = await computer(t), { users, calendar, storage } = await pc.start(); await fill(storage, "acc_1", { waiting: false });
  let answer; const asked = new Promise((resolve) => { pc.services.google = { fetchCalendars: () => { resolve(); return new Promise((give) => { answer = give; }); } }; });
  const sync = calendar.syncAllAccounts(); await asked;
  const removal = users.removeAccount("acc_1");
  while (users.accountState("acc_1") === "here") await new Promise((resolve) => setTimeout(resolve, 5));
  pc.services.google = null; answer([{ providerCalendarId: "late", name: "Late", timezone: "UTC" }]);
  await removal; await sync;
  assert.deepEqual((await storage.getCalendars()).filter((item) => item.accountId === "acc_1"), []);
});

test("a calendar an earlier version left behind is offered, never removed by itself; it goes, or into one on this computer", async (t) => {
  for (const choice of ["remove-calendar", "keep-calendar"]) {
    // The list of an earlier version, read whole: what is missing in it was removed.
    const pc = await computer(t, { accounts: null }); await writeFile(pc.list, JSON.stringify({ accounts: [entry("acc_2")] }));
    const { users, calendar, storage } = await pc.start(), { calendar: old, meeting } = await fill(storage, "acc_1"); await fill(storage, "acc_2", { waiting: false });
    await users._finishRemovals(); await calendar.syncAllAccounts();
    assert.deepEqual((await calendar.listSyncQuestions()).map(({ calendarId, kind, count, choices }) => ({ calendarId, kind, count, choices })), [{ calendarId: old.id, kind: "account-gone", count: 2, choices: ["keep-calendar", "remove-calendar"] }]);
    await assert.rejects(calendar.answerSyncQuestion({ calendarId: old.id, choice: "delete-there" }), { code: "NO_SUCH_QUESTION" });
    assert.equal((await calendar.answerSyncQuestion({ calendarId: old.id, choice })).count, 2);
    assert.equal(await storage.getCalendar(old.id), null);
    assert.deepEqual(await calendar.listSyncQuestions(), []);
    const kept = (await storage.getCalendars()).find((item) => item.name === "Work acc_1");
    if (choice === "remove-calendar") assert.deepEqual([kept, await storage.getEvent(meeting.id)], [undefined, null]);
    else {
      assert.deepEqual([kept.providerType, kept.accountId, (await storage.getEvent(meeting.id)).calendarId], ["local", null, kept.id]);
      await calendar.deleteEvent(meeting.id); // no account that would email the guests
      assert.equal((await storage.getEvent(meeting.id)) ?? null, null);
    }
    assert.deepEqual(pc.calls.filter((name) => /Event$/u.test(name)), []);
    assert.ok((await names(storage)).includes("Work acc_2"));
  }
});

test("while the sign-in is taken back at the provider, Calendar and Contacts take no change for the account; others and this computer do", async (t) => {
  const pc = await computer(t), { users, calendar, storage } = await pc.start(), { meeting, mine } = await fill(storage, "acc_1", { waiting: false }), other = await fill(storage, "acc_2", { waiting: false });
  const contacts = new UnifiedContactsService({ io: { emit() {} }, getService: async (name) => pc.services[name] ?? null });
  contacts.log = quiet; contacts.storage = new ContactsStorage({ baseDir: path.join(pc.dir, "contacts") }); await contacts.storage.init();
  t.after(async () => { await contacts.onServerStop().catch(() => {}); await contacts.storage.sqliteDb?.close?.(); });
  for (const id of ["acc_1", "acc_2"]) users._accounts.get(id).services.contacts = { enabled: true };
  pc.services.UnifiedContactsService = contacts; contacts.userAccountService = users;
  await contacts.ingestProviderSnapshot("acc_1", "source_acc_1", [{ providerContactId: "people/c1", name: "Ada", phones: ["+44 20 7946 0001"], emails: [] }]);
  const ada = (await contacts.listContacts()).contacts[0].id, local = (await storage.getCalendars()).find((item) => item.providerType === "local"), answers = {};
  const tries = {
    create: () => calendar.createEvent({ calendarId: meeting.calendarId, title: "New", ...when }), update: () => calendar.updateEvent(mine.id, { title: "Changed" }), delete: () => calendar.deleteEvent(mine.id),
    answer: () => calendar.respondToEvent(meeting.id, "accepted"), import: () => calendar.importIcs("BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:1\r\nSUMMARY:X\r\nDTSTART:20300302T090000Z\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n", meeting.calendarId),
    contact: () => contacts.updateContact(ada, { displayName: "Ada L" }), newContact: () => contacts.createContact({ displayName: "New", sourceId: "source_acc_1" }), contactGone: () => contacts.deleteContact(ada), contactsGone: () => contacts.batchDeleteContacts([ada]),
    otherAccount: () => calendar.updateEvent(other.mine.id, { title: "Changed" }), here: () => calendar.createEvent({ calendarId: local.id, title: "Here", ...when }), contactHere: () => contacts.createContact({ displayName: "Here", sourceId: "source_local" })
  };
  pc.services.google = { revoke: async () => { for (const [name, work] of Object.entries(tries)) answers[name] = await work().then(() => "done", (error) => (error.code === "ACCOUNT_BEING_REMOVED" ? error.message : `${error.code} ${error.message}`)); } };
  await users.removeAccount("acc_1");
  const refused = "This account is being removed.";
  assert.deepEqual(answers, { create: refused, update: refused, delete: refused, answer: refused, import: refused, contact: refused, newContact: refused, contactGone: refused, contactsGone: refused, otherAccount: "done", here: "done", contactHere: "done" });
  assert.equal(users.isBeingRemoved("acc_1"), false);
});

test("a change that began just before the count is written down first, and named", async (t) => {
  const pc = await computer(t), { users, calendar, storage } = await pc.start(), { mine } = await fill(storage, "acc_1", { waiting: false });
  const note = storage.enqueueMutation; let go, reached;
  const held = new Promise((resolve) => { go = resolve; }), first = new Promise((resolve) => { reached = resolve; });
  storage.enqueueMutation = async (change) => { reached(); await held; return note.call(storage, change); };
  calendar._processMutationQueue = async () => {}; // it stays unsent
  const change = calendar.updateEvent(mine.id, { title: "Changed" }); await first;
  const removal = users.removeAccount("acc_1").then(() => null, (error) => error);
  setTimeout(go, 50);
  assert.deepEqual([(await removal)?.code, (await removal)?.unsent?.apps], ["UNSENT_CHANGES", { Calendar: 1 }]);
  await change;
  assert.equal(users.accountState("acc_1"), "here");
});

test("every app whose database knows accounts says what becomes of their data", async () => {
  const root = path.resolve(import.meta.dirname, "../src/server"), folders = new Set();
  for (const file of await readdir(root, { recursive: true })) {
    if (!file.endsWith(".js") || file.includes("transpiled")) continue;
    if (/\baccount_id\s+(?:TEXT|INTEGER)/u.test(await readFile(path.join(root, file), "utf8"))) folders.add(path.dirname(file).split(path.sep)[0]);
  }
  const registered = Object.values(ACCOUNT_DATA).map((data) => data.folder).filter(Boolean).sort();
  assert.deepEqual([...folders].sort(), registered);
  for (const [app, data] of Object.entries(ACCOUNT_DATA)) assert.ok(typeof data.forget === "function" ? data.service : data.keeps?.length > 30, app);
});
