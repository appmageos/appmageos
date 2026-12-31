// Phone, the everyday jobs that place no call: the dial pad, the call list, finding and starring a contact, saving a
// number. Each job is also done the Assistant's way, has a failure case and is checked at the phone or contacts service.
// Nobody is called: with a phone account or a call on this machine nothing is tried at all, so even a broken key could
// not dial. The calls in the list are rows this script writes into Phone's own list; the numbers are fictional.
// Run: just test-apps-live --instance <n> --app org.appmage.Phone
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile, readdir, readlink } from "node:fs/promises";
import { promisify } from "node:util";
import { Database } from "bun:sqlite";
import { LiveApp } from "./live-app.mjs";

const app = new LiveApp({ uid: process.argv[2], appId: "org.appmage.Phone", name: "Phone" });
const word = `Live${Date.now().toString(36)}`;
const attr = JSON.stringify;
const FIELD = ".phone-number", SEARCH = ".phone-search-input", ROW = ".phone-results .phone-row", SETTINGS = "org.appmage.Settings";
const NO = '.oud-actions [data-action="cancel"]', YES = '.oud-actions [data-action="confirm"]';
const click = (selector) => ({ action: "click", selector });
const type = (selector, value) => ({ action: "type", selector, value });
const wait = (selector, state = "visible") => ({ action: "wait", selector, state, timeout: 15_000 });
const see = async (code) => (await app.person([{ action: "eval", code }]))[0];
const view = (name) => `.phone-nav [data-view="${name}"]`;
const show = (name) => app.person([click(view(name)), wait(`${view(name)}.active`)]);
const answer = (button) => app.overlay([wait(button), click(button)]);
const typed = () => see(`return document.querySelector(${attr(FIELD)})?.value ?? null;`);
const shownCalls = () => see('return [...document.querySelectorAll("[data-delete-call]")].map((item) => item.dataset.deleteCall);');
const shownNames = () => see(`return [...document.querySelectorAll("${ROW} .phone-row-name")].map((item) => item.textContent.trim().split(/\\s*\\n/u)[0]);`);
const state = async () => (await app.assistant("app.state.read", { id: "phone.state" })).value;
const same = (a, b) => assert.deepEqual([...a].sort(), [...b].sort());
const eventually = (probe, what) => app.until(probe, what, 15_000);

const history = (params = {}) => app.rpc("VoipRpc.getHistory", { limit: 500, ...params });
const mine = async () => (await history({ search: word })).calls;
const openCalls = async () => (await app.rpc("VoipRpc.listCalls")).filter((call) => !["ENDED", "FAILED"].includes(call.state));

/** The database the session's own server has open, whatever account and home it is. */
async function callList() {
  const group = (await promisify(execFile)("systemctl", ["show", "-P", "ControlGroup", `user-session-server@${app.uid}.service`])).stdout.trim();
  for (const pid of (await readFile(`/sys/fs/cgroup${group}/cgroup.procs`, "utf8")).split("\n").filter(Boolean)) {
    for (const fd of await readdir(`/proc/${pid}/fd`).catch(() => [])) {
      const file = await readlink(`/proc/${pid}/fd/${fd}`).catch(() => "");
      if (file.endsWith("/appmage/voip/calls.db")) return file;
    }
  }
  throw new Error("Phone's call list is not open in this session");
}

const made = new Map(); // call id -> name
let database;
const minutesAgo = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();
/** Puts an ended call in the list; it never took place. `answered` in seconds, 0 for nobody answered. */
function addCall(name, number, { direction = "outgoing", answered = 60, ago = 1 } = {}) {
  const callId = randomUUID(), at = minutesAgo(ago);
  database.query("INSERT INTO calls (call_id,direction,peer_uri,display_name,state,media_owner,started_at,established_at,ended_at,duration_seconds) VALUES (?,?,?,?,'ENDED','human',?,?,?,?)")
    .run(callId, direction, `sip:${number}@example.test;transport=tls`, name && `${name} ${word}`, at, answered ? at : null, at, answered);
  if (name) made.set(callId, `${name} ${word}`);
  return callId;
}
app.cleanup(async () => {
  if (!database) return;
  database.query("DELETE FROM calls WHERE peer_uri = ?").run(uriOf(UNKNOWN));
  for (const callId of made.keys()) database.query("DELETE FROM calls WHERE call_id = ?").run(callId);
  database.close();
  assert.equal((await mine()).length, 0, "calls of this run are left in the list");
});

const contacts = async (params = {}) => (await app.rpc("ContactsRpc.listContacts", { search: word, limit: 200, ...params })).contacts;
const contact = async (name) => {
  const found = (await contacts()).filter((item) => item.displayName === `${name} ${word}`);
  assert.ok(found.length < 2, `${name} is there ${found.length} times`);
  return found[0] ? app.rpc("ContactsRpc.getContact", { contactId: found[0].id }) : null;
};
const saveHere = (name, more = {}) => app.rpc("ContactsRpc.createContact", { displayName: `${name} ${word}`, sourceId: "source_local", ...more });
const numbers = (item) => (item?.phones || []).map((phone) => String(phone.value ?? phone).replace(/\D/gu, ""));
app.cleanup(async () => {
  const left = (await contacts()).map((item) => item.id);
  if (left.length) await app.rpc("ContactsRpc.batchDeleteContacts", { contactIds: left });
  assert.equal((await contacts()).length, 0, "contacts of this run are left");
});

const settings = async () => (await app.rpc("DesktopWindowRpc.listWindows")).filter((item) => item.appId === SETTINGS);
let settingsOurs = false;
const closeSettings = async () => {
  if (settingsOurs) for (const window of await settings()) await app.rpc("DesktopWindowRpc.performAction", { id: window.id, action: "close" });
  await eventually(async () => !(await settings()).length, "Settings did not close");
};
app.cleanup(() => (settingsOurs ? closeSettings() : null));

const UNKNOWN = "+12025550147"; // in the call list, in no contact
const uriOf = (number) => `sip:${number}@example.test;transport=tls`;

let anna, missed, declined, before = 0;
const accounts = await app.rpc("VoipRpc.listAccounts");
if (accounts.length) app.stopped = "There is a phone account on this machine: this script never runs beside one that can call people";
else if ((await openCalls()).length) app.stopped = "There is a call on this machine";
else {
  before = (await history({ limit: 1 })).total;
  database = new Database(await callList());
  database.exec("PRAGMA busy_timeout = 5000");
  for (let i = 0; i < 118; i++) addCall(`Row ${String(i).padStart(3, "0")}`, "+12025550199", { ago: 100 + i });
  addCall(null, UNKNOWN, { direction: "incoming", ago: 4 });
  declined = addCall("Dora", "+12025550103", { direction: "incoming", answered: 0, ago: 3 });
  database.query("UPDATE calls SET disposition = 'rejected' WHERE call_id = ?").run(declined);
  missed = addCall("Bert", "+12025550102", { direction: "incoming", answered: 0, ago: 2 });
  anna = addCall("Anna", "+12025550101", { ago: 1 });
  settingsOurs = !(await settings()).length;
}
const ALL = made.size;

/** Searches the open list and waits until the page shows what the service finds. */
const search = async (text, count) => {
  await app.person([type(SEARCH, text), { action: "sleep", ms: 500 }]); // the page asks the service a moment after the last key
  await eventually(async () => (await see(`return document.querySelectorAll("${ROW}").length;`)) === count, `The search for "${text}" does not show ${count} rows`);
};

try {
  // --- The window and its pages ----------------------------------------------------------------------------------------
  await app.test("Recents shows the calls of the phone service, newest first, with numbers and not addresses", { job: ["select-view", "read-phone-state", "read-history"], way: "person" }, async () => {
    await app.openFromLauncher();
    await show("recents");
    const expected = (await history({ limit: 100 })).calls.map((call) => call.callId);
    assert.deepEqual(expected.slice(0, 3), [anna, missed, declined]);
    await eventually(async () => (await shownCalls()).length === expected.length, "Recents does not show the calls");
    assert.deepEqual(await shownCalls(), expected);
    const text = await see(`return document.querySelector(".phone-results").textContent;`);
    assert.ok(text.includes("+12025550101") && !text.includes("sip:"), "a call shows its address instead of the number");
    const now = await state();
    assert.deepEqual([now.currentView, now.list.shown, now.list.total], ["recents", expected.length, before + ALL + 1]);
  });
  await app.test("The Assistant opens each page and reads where Phone is", { job: ["select-view", "read-phone-state", "read-history"], way: "assistant" }, async () => {
    for (const name of ["contacts", "favorites", "voicemail", "dialpad", "recents"]) {
      await app.assistant("phone.view.select", name);
      assert.equal(await see('return document.querySelector(".phone-nav [data-view].active").dataset.view;'), name);
      assert.equal((await state()).currentView, name);
    }
    const [first] = (await history({ search: `anna ${word}` })).calls;
    assert.deepEqual([first.callId, first.direction, first.duration], [anna, "outgoing", 60]);
  });
  await app.test("A page or a list that does not exist is refused, and the open page stays", { job: ["select-view", "read-phone-state", "read-history"], way: "failure" }, async () => {
    await assert.rejects(app.assistant("phone.view.select", "settings"));
    await assert.rejects(app.assistant("app.state.read", { id: "phone.nothing" }));
    await assert.rejects(history({ limit: 0 }));
    assert.equal((await state()).currentView, "recents");
  });

  // --- The dial pad ----------------------------------------------------------------------------------------------------
  await app.test("The keys type a number, the erase key takes it back", { job: "fill-number", way: "person" }, async () => {
    await show("dialpad");
    await app.person([..."2025550"].map((key) => click(`.phone-key[data-key="${key}"]`)));
    assert.equal(await typed(), "2025550");
    await app.person([click(".phone-backspace-btn")]);
    assert.equal(await typed(), "202555");
    assert.equal((await state()).numberTyped, true);
    await app.person([{ action: "key", selector: "body", key: "Escape" }]);
    assert.deepEqual([await typed(), (await openCalls()).length], ["", 0]);
  });
  await app.test("A number the Assistant fills in is shown and marked, and Enter does not call it", { job: "fill-number", way: "assistant" }, async () => {
    await show("recents");
    await app.assistant("phone.number.set", { number: "+12025550101" });
    assert.equal(await typed(), "+12025550101");
    await app.person([wait(".phone-link-note")]);
    // Without an account a try to call ends in a message, so no message means that nothing was tried.
    const told = await see(`const { notifier } = app, real = notifier.notify, told = [];
      notifier.notify = function (...args) { told.push(String(args[0])); return real.apply(this, args); };
      try {
        for (const from of [document.querySelector(${attr(FIELD)}), document.body]) {
          from.focus();
          from.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
          await new Promise((done) => setTimeout(done, 1500));
        }
      } finally { notifier.notify = real; }
      return told;`);
    assert.deepEqual(told, []);
    assert.deepEqual([(await openCalls()).length, (await history({ limit: 1 })).total], [0, before + ALL + 1]);
  });
  await app.test("A number that is too long is refused and the dial pad keeps what it has", { job: "fill-number", way: "failure" }, async () => {
    await assert.rejects(app.assistant("phone.number.set", { number: "5".repeat(257) }));
    assert.equal(await typed(), "+12025550101");
    await app.assistant("phone.number.set", { number: "" });
    assert.equal(await typed(), "");
  });

  // --- The way to an account -------------------------------------------------------------------------------------------
  const opensAccounts = async (open) => {
    assert.ok(settingsOurs, "Settings was open before this script; close it first");
    await open();
    await eventually(async () => (await settings()).length === 1, "Settings did not open");
    await closeSettings();
  };
  await app.test("Without a phone account the dial pad says so and leads to Settings", { job: "open-account-settings", way: "person" }, () => opensAccounts(async () => {
    await show("dialpad");
    await app.person([click(".phone-notice [data-open-accounts]")]);
  }));
  await app.test("The Assistant opens the same settings", { job: "open-account-settings", way: "assistant" }, () => opensAccounts(() => app.assistant("phone.accounts.open")));
  await app.test("Phone takes no sign-in data for an account; nothing opens and none is made", { job: "open-account-settings", way: "failure" }, async () => {
    await assert.rejects(app.assistant("phone.accounts.open", { password: "none" }));
    assert.deepEqual([(await settings()).length, (await app.rpc("VoipRpc.listAccounts")).length], [0, 0]);
  });

  // --- Find a call -----------------------------------------------------------------------------------------------------
  await app.test("Typing a name or a number in Recents finds the call", { job: "search-list", way: "person" }, async () => {
    await show("recents");
    await search(`anna ${word}`, 1);
    assert.deepEqual(await shownCalls(), [anna]);
    await search("(202) 555-0102", (await history({ search: "(202) 555-0102" })).total);
    assert.ok((await shownCalls()).includes(missed));
  });
  await app.test("The Assistant's search shows what the phone service finds", { job: "search-list", way: "assistant" }, async () => {
    const { found } = await app.assistant("phone.search.set", { text: `bert ${word}` });
    assert.equal(found, 1);
    assert.deepEqual(await shownCalls(), (await history({ search: `bert ${word}` })).calls.map((call) => call.callId));
  });
  await app.test("A name nobody has shows no calls, and a page without a list has no search", { job: "search-list", way: "failure" }, async () => {
    await search(`nobody ${word}`, 0);
    await show("dialpad");
    await assert.rejects(app.assistant("phone.search.set", { text: word }));
  });

  await app.test("Missed shows the calls nobody answered, not the declined one", { job: "filter-missed-calls", way: "person" }, async () => {
    await show("recents");
    await search(word, 100);
    await app.person([click('[data-history-filter="missed"]'), wait('[data-history-filter="missed"].active')]);
    await eventually(async () => (await shownCalls()).length === 1, "The missed calls are not shown alone");
    assert.deepEqual(await shownCalls(), [missed]);
    assert.deepEqual((await history({ search: word, missed: true })).calls.map((call) => call.callId), [missed]);
  });
  await app.test("The Assistant shows all calls again, and only the missed ones", { job: "filter-missed-calls", way: "assistant" }, async () => {
    assert.equal((await app.assistant("phone.history.filter.set", { filter: "all" })).found, ALL);
    assert.equal((await app.assistant("phone.history.filter.set", { filter: "missed" })).found, 1);
    assert.deepEqual(await shownCalls(), [missed]);
    await app.assistant("phone.history.filter.set", { filter: "all" });
  });
  await app.test("The filter belongs to Recents and knows two choices", { job: "filter-missed-calls", way: "failure" }, async () => {
    await assert.rejects(app.assistant("phone.history.filter.set", { filter: "answered" }));
    await show("contacts");
    await assert.rejects(app.assistant("phone.history.filter.set", { filter: "missed" }));
    assert.equal((await state()).historyFilter, "all");
  });

  await app.test("Show more brings the older calls", { job: "show-more", way: "person" }, async () => {
    await show("recents");
    await search(word, 100);
    await app.person([click("[data-show-more]"), wait("[data-show-more]", "absent")]);
    same(await shownCalls(), (await mine()).map((call) => call.callId));
  });
  await app.test("The Assistant's Show more loads the same rows", { job: "show-more", way: "assistant" }, async () => {
    await show("recents");
    await search(word, 100);
    const { before: had, shown, total } = await app.assistant("phone.list.more");
    assert.deepEqual([had, shown, total], [100, ALL, ALL]);
    assert.equal((await shownCalls()).length, ALL);
  });
  await app.test("At the end of the list there is nothing more to load", { job: "show-more", way: "failure" }, async () => {
    await assert.rejects(app.assistant("phone.list.more"));
    assert.equal((await shownCalls()).length, ALL);
  });

  // --- Contacts in Phone -----------------------------------------------------------------------------------------------
  let cara;
  await app.test("A contact with a number is found in Contacts and while typing on the dial pad", { job: "find-contact-to-call", way: "person" }, async () => {
    await saveHere("Cara", { phones: [{ value: "+12025550105", label: "mobile" }] });
    cara = await contact("Cara");
    await show("contacts");
    await search(`cara ${word}`, 1);
    assert.deepEqual(await shownNames(), [`Cara ${word}`]);
    await show("dialpad");
    await app.person([type(FIELD, "2025550105"), wait('.phone-suggestion-chip[data-call-target="+12025550105"]')]); // shown only: a press would call
    await app.person([{ action: "key", selector: "body", key: "Escape" }, type(FIELD, "")]);
  });
  await app.test("The Assistant finds the same contact by its number and by its name", { job: "find-contact-to-call", way: "assistant" }, async () => {
    for (const text of ["202 555 0105", `cara ${word}`]) {
      const { contacts: found } = await app.rpc("ContactsRpc.listContacts", { hasPhone: true, keypad: true, search: text, limit: 50 });
      assert.ok(found.some((item) => item.id === cara.id), text);
    }
  });
  await app.test("A contact without a number is not offered for calling", { job: "find-contact-to-call", way: "failure" }, async () => {
    await saveHere("Emil", { emails: [{ value: `emil.${word}@example.test` }] });
    assert.ok(await contact("Emil"));
    await show("contacts");
    await search(`emil ${word}`, 0);
    assert.equal((await contacts({ hasPhone: true, search: `emil ${word}` })).length, 0);
  });

  const starred = async () => Boolean((await contact("Cara")).starred);
  await app.test("The star makes a contact a favorite", { job: "set-favorite", way: "person" }, async () => {
    await show("contacts");
    await search(`cara ${word}`, 1);
    await app.person([click(`[data-toggle-star=${attr(cara.id)}]`), wait(`[data-toggle-star=${attr(cara.id)}].starred`)]);
    assert.equal(await starred(), true);
    await show("favorites");
    await eventually(async () => (await shownNames()).includes(`Cara ${word}`), "Favorites does not show the contact");
  });
  await app.test("The Assistant takes the star away and gives it back", { job: "set-favorite", way: "assistant" }, async () => {
    await app.rpc("ContactsRpc.setFavorite", { contactId: cara.id, starred: false });
    assert.equal(await starred(), false);
    await app.rpc("ContactsRpc.setFavorite", { contactId: cara.id, starred: true });
    assert.equal(await starred(), true);
  });
  await app.test("A contact that is not there can't be a favorite", { job: "set-favorite", way: "failure" }, async () => {
    const count = (await contacts({ starred: true })).length;
    await assert.rejects(app.rpc("ContactsRpc.setFavorite", { contactId: `none-${word}`, starred: true }));
    assert.equal((await contacts({ starred: true })).length, count);
  });

  const ADD = `[data-add-contact-num=${attr(UNKNOWN)}]`, NAME = ".phone-modal-name-input";
  const openAdd = async () => {
    await show("recents");
    await app.person([wait(ADD), click(ADD), wait(NAME)]);
    // Several places to save: this computer, so that no online account gets the contact.
    if (await see('return Boolean(document.querySelector("[data-modal-place]"));')) await app.person([{ action: "select", selector: "[data-modal-place]", value: "source_local" }]);
  };
  await app.test("Without a name no contact is saved, and Cancel closes the window", { job: "save-contact", way: "failure" }, async () => {
    await openAdd();
    await app.person([click("[data-modal-save]"), { action: "sleep", ms: 500 }, wait(NAME), click("[data-modal-cancel]"), wait(NAME, "absent")]);
    assert.ok(!(await contacts()).some((item) => numbers(item).includes("12025550147")));
  });
  await app.test("An unknown caller is saved as a contact with the number", { job: "save-contact", way: "person" }, async () => {
    await openAdd();
    await app.person([type(NAME, `Fred ${word}`), click("[data-modal-save]"), wait(NAME, "absent")]);
    assert.deepEqual(numbers(await eventually(() => contact("Fred"), "The contact is not in the contacts service")), ["12025550147"]);
    await app.person([wait(ADD, "absent")]);
  });
  await app.test("A contact the Assistant saves is found in Phone", { job: "save-contact", way: "assistant" }, async () => {
    await saveHere("Gina", { phones: [{ value: "+12025550106", label: "mobile" }] });
    assert.deepEqual(numbers(await contact("Gina")), ["12025550106"]);
    await show("contacts");
    await search(`gina ${word}`, 1);
  });

  // --- Tidy up the list ------------------------------------------------------------------------------------------------
  const inList = async (callId) => (await mine()).some((call) => call.callId === callId);
  const askDelete = async (callId, text) => { await show("recents"); await search(text, 1); await app.person([click(`[data-delete-call=${attr(callId)}]`)]); };
  await app.test("Cancel keeps the call, and a call that is not there can't be deleted", { job: "delete-call", way: "failure" }, async () => {
    await askDelete(missed, `bert ${word}`);
    await answer(NO);
    await assert.rejects(app.assistant("phone.call.delete", { callId: randomUUID() }));
    assert.equal((await mine()).length, ALL);
  });
  await app.test("Delete removes that one call for good", { job: "delete-call", way: "person" }, async () => {
    await askDelete(missed, `bert ${word}`);
    await answer(YES);
    await eventually(async () => !(await inList(missed)), "The call is still in the list");
    assert.equal((await mine()).length, ALL - 1);
  });
  await app.test("The Assistant deletes one call by its id", { job: "delete-call", way: "assistant" }, async () => {
    await app.assistant("phone.call.delete", { callId: declined });
    assert.deepEqual([await inList(declined), (await mine()).length], [false, ALL - 2]);
  });

  await app.test("Closed and opened again: the calls and contacts are as they were left, and no search or number is kept", { job: ["select-view", "read-phone-state", "read-history", "fill-number", "open-account-settings", "search-list", "filter-missed-calls", "show-more", "find-contact-to-call", "set-favorite", "save-contact", "delete-call"], way: "reopen" }, async () => {
    await app.close();
    await app.openFromLauncher();
    const now = await state();
    assert.deepEqual([now.currentView, now.numberTyped, now.searchQuery, now.historyFilter, now.accountCount], ["dialpad", false, "", "all", 0]);
    assert.equal(await typed(), "");
    await app.person([wait(".phone-notice [data-open-accounts]")]);
    await show("recents");
    await search(word, 100);
    assert.ok(await see('return Boolean(document.querySelector("[data-show-more]"));'));
    const rows = await shownCalls();
    assert.ok(rows.includes(anna) && !rows.includes(missed) && !rows.includes(declined));
    await show("favorites");
    await search(`cara ${word}`, 1);
    await show("contacts");
    await search(`fred ${word}`, 1);
  });

  // --- Clear the list --------------------------------------------------------------------------------------------------
  // This takes every call, so only where all of them are this script's own.
  const onlyOurs = async () => (await history()).calls.every((call) => made.has(call.callId) || call.peerUri === uriOf(UNKNOWN)) && (await history({ limit: 1 })).total <= 500;
  const clears = (name, about, run) => (before ? app.notRun(name, about, "The list has calls that this script did not make")
    : app.test(name, about, async () => { assert.ok(await onlyOurs(), "The list has calls that this script did not make"); await run(); }));
  const askClear = async () => { await show("recents"); await app.person([wait("[data-clear-history]"), click("[data-clear-history]")]); };
  await clears("Cancel keeps the whole list", { job: "clear-history", way: "failure" }, async () => {
    const { total } = await history({ limit: 1 });
    assert.ok(total > 0);
    await askClear();
    await answer(NO);
    assert.equal((await history({ limit: 1 })).total, total);
  });
  await clears("Clear History empties the list", { job: "clear-history", way: "person" }, async () => {
    await askClear();
    await answer(YES);
    await eventually(async () => (await history({ limit: 1 })).total === 0, "There are still calls in the list");
    await eventually(async () => (await shownCalls()).length === 0, "Recents still shows calls");
  });
  await clears("The Assistant clears the list", { job: "clear-history", way: "assistant" }, async () => {
    addCall("Hana", "+12025550107");
    assert.equal((await mine()).length, 1);
    await app.assistant("phone.history.clear");
    assert.equal((await history({ limit: 1 })).total, 0);
  });
  await clears("Closed and opened again the list is still empty", { job: "clear-history", way: "reopen" }, async () => {
    await app.close();
    await app.openFromLauncher();
    await show("recents");
    assert.deepEqual([await shownCalls(), (await state()).list.total], [[], 0]);
  });
} finally { await app.finish(); }
