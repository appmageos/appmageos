// What a person does to a mail while Mail talks with the server, and emptying Trash (Mail usage.md M8, M12, W10): nothing is lost.
import { parseMailSearch } from "../src/server/mail/mailSearch.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { withMail } from "./helpers/mail-service.js";
import { fakeGmail } from "./helpers/fake-gmail.js";
import { fakeImap, rawMail } from "./helpers/fake-imap.js";
import { fakeOutlook } from "./helpers/fake-outlook.js";
import { receiveFailure } from "../src/server/mail/receiveReasons.js";

const withGmail = (run) => withMail(async (home) => { const gmail = fakeGmail(); home.useGmail(gmail); await run(home, gmail, await home.start()); });
const withImap = (run, capabilities) => withMail(async (home) => {
  const imap = await fakeImap({ folders: { INBOX: "", Sent: "\\Sent", Archive: "\\Archive", Trash: "\\Trash" }, capabilities });
  try { home.useImap(imap); await run(home, imap, await home.start()); } finally { await imap.close(); }
});
const withOutlook = (run) => withMail(async (home) => { const box = await fakeOutlook(); home.useOutlook(box); try { await run(home, box, await home.start()); } finally { await box.close(); } });
const offline = () => Object.assign(new Error("x"), { code: "ENOTFOUND" });
const refusal = () => Object.assign(new Error("no"), { status: 400 });
const row = async (s, id) => { const r = await s.storage.sqliteDb.get("SELECT * FROM mail_messages WHERE id = ?", [id]); return r ? { trash: Boolean(r.is_trashed), folder: r.folder_id, starred: Boolean(r.is_starred), unread: Boolean(r.is_unread) } : null; };
const waiting = async (s) => (await s.storage.sqliteDb.all("SELECT change_json FROM mail_changes")).map((r) => JSON.parse(r.change_json));
/** Runs `act` once, right before `name` of `object` does its work. */
const before = (object, name, act) => {
  const former = object[name];
  object[name] = async function once(...args) { object[name] = former; await act(); return former.apply(object, args); };
};

/** A mail deleted without a connection; the account is still marked as unreachable when the next check begins. */
async function deletedOffline(gmail, s) {
  gmail.put({ id: "a", quiet: true });
  await s.syncAccount("acc_1");
  gmail.plan.fail = offline;
  await s.batchDeleteMessages(["gmsg_a"]);
  assert.equal((await row(s, "gmsg_a")).trash, true);
}

for (const [when, method] of [["while the refused mail is read again", "GET"], ["while the delete itself is on its way", "POST"]]) {
  test(`M8: a refused delete is undone here also when the mail got a star ${when}`, () => withGmail(async (home, gmail, s) => {
    await deletedOffline(gmail, s);
    let tried = 0, starred = false;
    gmail.plan.fail = async (asked, url) => {
      const trash = asked === "POST" && /a\/trash|a\/modify/u.test(url.pathname);
      if (asked === method && !starred && /messages\/a\b/u.test(url.pathname) && (method === "POST" || tried)) { starred = true; await s.setFlags("gmsg_a", { starred: true }); }
      if (trash && !gmail.taken) { tried += 1; gmail.taken = true; return refusal(); }
      return null;
    };
    await s.syncAccount("acc_1");
    assert.ok(starred);
    assert.deepEqual(await row(s, "gmsg_a"), { trash: false, folder: "inbox", starred: true, unread: true });
    assert.deepEqual(await waiting(s), [{ starred: true }], "only the star is still to be told");
    assert.equal(home.notices.length, 1);
    await s.syncAccount("acc_1");
    assert.deepEqual(gmail.mails.get("a").labelIds.sort(), ["INBOX", "STARRED", "UNREAD"]);
    assert.deepEqual(await row(s, "gmsg_a"), { trash: false, folder: "inbox", starred: true, unread: true });
    assert.deepEqual(await waiting(s), []);
  }));
}

test("M8: with a change that waits, everything else about the mail still comes from the server", () => withGmail(async (home, gmail, s) => {
  gmail.put({ id: "a", quiet: true });
  await s.syncAccount("acc_1");
  gmail.plan.fail = offline;
  await s.setFlags("gmsg_a", { starred: true });
  gmail.plan.fail = (method) => (method === "POST" ? offline() : null);
  gmail.label("a", ["TRASH"], ["INBOX", "UNREAD"]);
  await s.sync.received.applyFlags("acc_1", [{ ref: "a", unread: false, starred: false, trashed: true, inbox: false }], new Date().toISOString());
  assert.deepEqual([await row(s, "gmsg_a")].map(({ trash, starred, unread }) => [trash, starred, unread]), [[true, true, false]]);
}));

for (const [what, act] of [["read", (s, run) => before(s.storage, "upsertMessage", run)], ["compared", (s, run) => before(s.storage.sqliteDb, "batch", run)]]) {
  test(`M8: a star set at the very moment the mail is ${what} shows at once`, () => withGmail(async (home, gmail, s) => {
    gmail.put({ id: "a", quiet: true });
    await s.syncAccount("acc_1");
    s.sync.unreachable.set("acc_1", Date.now() + 60_000);
    const since = new Date(Date.now() + 1).toISOString(), box = [{ ref: "a", unread: false }];
    await new Promise((done) => setTimeout(done, 5));
    act(s, () => s.setFlags("gmsg_a", { starred: true }));
    if (what === "read") await s.sync._with("acc_1", (mailbox) => s.sync._read("acc_1", mailbox, ["a"], { count: 0, fresh: [], since: null }));
    else await s.sync.received.applyFlags("acc_1", box, new Date(Date.parse(since) + 60_000).toISOString());
    assert.equal((await row(s, "gmsg_a")).starred, true);
    assert.deepEqual(await waiting(s), [{ starred: true }]);
    if (what === "compared") assert.equal((await row(s, "gmsg_a")).unread, false, "and what the server said counts too");
  }));
}

/** Shows a mail in Trash here that the server has in the inbox, as an earlier fault left it. */
const strand = (s) => s.storage.sqliteDb.run("UPDATE mail_messages SET is_trashed = 1").then(() => s.storage.messages.clear());

test("M12: a mail that is in Trash only here is not lost by emptying it (Gmail)", () => withGmail(async (home, gmail, s) => {
  gmail.put({ id: "a", quiet: true });
  await s.syncAccount("acc_1");
  await strand(s);
  gmail.put({ id: "b", labels: ["TRASH"], quiet: true });
  assert.equal((await s.emptyFolder({ folder: "trash" })).success, true);
  assert.deepEqual([await row(s, "gmsg_a"), [...gmail.mails.keys()]], [{ trash: false, folder: "inbox", starred: false, unread: true }, ["a"]]);
}));

for (const capabilities of ["IMAP4rev1 MOVE UIDPLUS", "IMAP4rev1"]) {
  test(`M12: a mail that is in Trash only here is not lost by emptying it (${capabilities})`, () => withImap(async (home, imap, s) => {
    imap.put("INBOX", rawMail({ id: "a", subject: "keep" }));
    await s.syncAccount("acc_1");
    await strand(s);
    assert.deepEqual(await s.emptyFolder({ folder: "trash" }), { success: true, deleted: 0, problems: [] });
    assert.deepEqual([(await home.inbox(s)).map((m) => m.subject), imap.folders.get("INBOX").mails.length], [["keep"], 1]);
  }, capabilities));

  test(`M12: a mail deleted without a connection is deleted for good, there too (${capabilities})`, () => withImap(async (home, imap, s) => {
    imap.put("INBOX", rawMail({ id: "a" })); imap.put("INBOX", rawMail({ id: "b" }));
    await s.syncAccount("acc_1");
    const [{ id }] = await home.inbox(s);
    s.sync.unreachable.set("acc_1", Date.now() + 60_000);
    await s.batchDeleteMessages([id]);
    s.sync.unreachable.clear();
    assert.deepEqual(await s.emptyFolder({ folder: "trash" }), { success: true, deleted: 1, problems: [] });
    // Without UIDPLUS the original stays in the inbox marked as deleted: an EXPUNGE there would remove other programs' mails too.
    const kept = imap.folders.get("INBOX").mails.filter((m) => !m.flags.has("\\Deleted"));
    assert.deepEqual([kept.length, imap.folders.get("Trash").mails.length, await row(s, id)], [1, 0, null]);
    await s.syncAccount("acc_1", { all: true });
    assert.equal((await s.storage.sqliteDb.all("SELECT id FROM mail_messages")).length, 1);
  }, capabilities));
}

test("M12: a mail that is in Trash only here is not lost by emptying it (Outlook)", () => withOutlook(async (home, box, s) => {
  box.put({ quiet: true, subject: "keep" });
  await s.syncAccount("acc_1");
  await strand(s);
  assert.equal((await s.emptyFolder({ folder: "trash" })).success, true);
  assert.deepEqual([(await home.inbox(s)).map((m) => m.subject), box.mails.size], [["keep"], 1]);
}));

test("M12: a delete that the server refuses is told, and the mail stays", () => withGmail(async (home, gmail, s) => {
  await deletedOffline(gmail, s);
  s.sync.unreachable.clear();
  gmail.plan.fail = (method, url) => (method === "POST" && /messages\/a\//u.test(url.pathname) ? refusal() : null);
  await s.emptyFolder({ folder: "trash" });
  assert.deepEqual([(await row(s, "gmsg_a")).trash, gmail.mails.has("a"), home.notices.length], [false, true, 1]);
}));

test("W10, M8: a full mailbox is named; a busy server is not mistaken for one", () => {
  const imap = (imapCode, message = "no") => Object.assign(new Error(message), { code: "IMAP_REFUSED", imapCode });
  assert.deepEqual([imap("OVERQUOTA"), imap("", "Quota exceeded"), Object.assign(new Error("x"), { status: 507 }), Object.assign(new Error("Quota exceeded for quota metric"), { status: 403 }), imap("INUSE")].map(receiveFailure),
    ["MAILBOX_FULL", "MAILBOX_FULL", "MAILBOX_FULL", "TEMPORARY", "TEMPORARY"]);
});

// Several changes in a row, refused or cut off anywhere: the last one counts, and the mail is there once.
const shownIn = (imap) => Object.fromEntries(["INBOX", "Archive", "Trash"].map((f) => [f, imap.folders.get(f).mails.filter((m) => !m.flags.has("\\Deleted")).length]));
const first = async (home, imap, s) => { imap.put("INBOX", rawMail({ id: "a" })); await s.syncAccount("acc_1"); return (await home.inbox(s))[0].id; };
const withoutConnection = async (s, act) => { s.sync.unreachable.set("acc_1", Date.now() + 60_000); await act(); s.sync.unreachable.clear(); };
const mailsHere = async (s) => (await s.storage.sqliteDb.all("SELECT is_trashed FROM mail_messages")).map((r) => r.is_trashed);

for (const capabilities of ["IMAP4rev1 MOVE UIDPLUS", "IMAP4rev1 UIDPLUS", "IMAP4rev1"]) {
  test(`M8: archived without a connection, then deleted with one: it stays in Trash (${capabilities})`, () => withImap(async (home, imap, s) => {
    const id = await first(home, imap, s);
    await withoutConnection(s, () => s.moveMessages([id], "archive"));
    await s.batchDeleteMessages([id]);
    assert.deepEqual([shownIn(imap), await waiting(s)], [{ INBOX: 0, Archive: 0, Trash: 1 }, []]);
    for (let i = 0; i < 2; i += 1) await s.syncAccount("acc_1");
    assert.deepEqual([shownIn(imap), await mailsHere(s)], [{ INBOX: 0, Archive: 0, Trash: 1 }, [1]]);
  }, capabilities));
}

test("M8: a star set without a connection and taken away with one does not come back (Gmail)", () => withGmail(async (home, gmail, s) => {
  gmail.put({ id: "a", quiet: true });
  await s.syncAccount("acc_1");
  await withoutConnection(s, () => s.setFlags("gmsg_a", { starred: true }));
  await s.setFlags("gmsg_a", { starred: false });
  assert.deepEqual(await waiting(s), []);
  await s.syncAccount("acc_1");
  assert.deepEqual([gmail.mails.get("a").labelIds.sort(), (await row(s, "gmsg_a")).starred], [["INBOX", "UNREAD"], false]);
}));

test("R3: a server that lets mails be marked but not expunged: the move is done, and the mail is shown", () => withImap(async (home, imap, s) => {
  const id = await first(home, imap, s);
  imap.plan.refuse = { "UID EXPUNGE": "[NOPERM] not allowed" };
  await s.moveMessages([id], "archive");
  for (let i = 0; i < 2; i += 1) await s.syncAccount("acc_1", { all: true });
  assert.deepEqual([shownIn(imap), (await mailsHere(s)).length], [{ INBOX: 0, Archive: 1, Trash: 0 }, 1]);
}, "IMAP4rev1 UIDPLUS"));

for (const capabilities of ["IMAP4rev1 UIDPLUS", "IMAP4rev1"]) for (const second of ["UID COPY", "UID STORE"]) {
  test(`R3: an archive that is cut off, then a delete that is cut off after ${second}: one mail, in Trash (${capabilities})`, () => withImap(async (home, imap, s) => {
    const id = await first(home, imap, s);
    imap.plan.dropAfter = "UID STORE"; await s.moveMessages([id], "archive"); s.sync.unreachable.clear();
    imap.plan.dropAfter = second; await s.batchDeleteMessages([id]); s.sync.unreachable.clear();
    for (let i = 0; i < 3; i += 1) await s.syncAccount("acc_1", { all: true });
    assert.deepEqual([shownIn(imap), await mailsHere(s)], [{ INBOX: 0, Archive: 0, Trash: 1 }, [1]]);
  }, capabilities));
}

test("R3: a search between a move that was cut off and the next check shows no mail twice", () => withImap(async (home, imap, s) => {
  const id = await first(home, imap, s);
  imap.plan.dropAfter = "UID COPY"; await s.moveMessages([id], "archive"); s.sync.unreachable.clear();
  await s.sync.search("acc_1", parseMailSearch(""));
  for (let i = 0; i < 3; i += 1) await s.syncAccount("acc_1", { all: true });
  assert.deepEqual([shownIn(imap), (await mailsHere(s)).length], [{ INBOX: 0, Archive: 1, Trash: 0 }, 1]);
}, "IMAP4rev1 UIDPLUS"));

test("M8: a refusal puts back what waited before, and keeps what was done meanwhile", () => withGmail(async (home, gmail, s) => {
  gmail.put({ id: "a", quiet: true });
  await s.syncAccount("acc_1");
  const { changes } = s.sync, mail = { id: "gmsg_a", accountId: "acc_1" }, earlier = { place: "archive" };
  await changes.add([mail], earlier);
  await changes.put(mail, { place: "trash", unsaid: true }, earlier);
  await changes.add([mail], { starred: true });
  await changes.put(mail, { place: "trash", copying: { from: "x" }, unsaid: true }, { place: "trash" });
  assert.deepEqual(await waiting(s), [{ place: "trash", copying: { from: "x" }, unsaid: true, starred: true }]);
  await changes.takeBack("gmsg_a", { place: "trash" }, earlier);
  assert.deepEqual(await waiting(s), [{ place: "archive", starred: true }]);
}));

test("M8, R9: the windows hear that a waiting change was told and that an account was checked the first time, also when no mail changed", () => withGmail(async (home, gmail, s) => {
  const heard = () => home.events.splice(0).filter(([event, { action }]) => event === "mail-changed" && action === "status").length;
  await s.syncAccount("acc_1");
  assert.equal(heard(), 1, "the first check of an empty mailbox");
  gmail.put({ id: "a" });
  await s.syncAccount("acc_1");
  await withoutConnection(s, () => s.setFlags("gmsg_a", { starred: true }));
  heard();
  await s.syncAccount("acc_1");
  assert.equal(heard(), 1);
  await s.syncAccount("acc_1");
  assert.equal(heard(), 0, "nothing new to say");
}));
