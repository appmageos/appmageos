// Every folder of the person (Mail usage.md R12, R13, M9-M12, W10), with the real provider, service and storage.
import { test } from "node:test";
import assert from "node:assert/strict";
import { withMail } from "./helpers/mail-service.js";
import { fakeImap, rawMail } from "./helpers/fake-imap.js";
import { fakeSmtp } from "./helpers/fake-smtp.js";
import { fakeGmail } from "./helpers/fake-gmail.js";
import { readFolderPath, writeFolderPath } from "../src/server/mail/boxes/folderNames.js";

const STANDARD = { INBOX: "", Sent: "\\Sent", Archive: "\\Archive", Trash: "\\Trash", Junk: "\\Junk", Drafts: "\\Drafts" };
const withImap = (run, options) => withMail(async (home) => {
  const imap = await fakeImap({ folders: { ...STANDARD, Work: "" }, ...options });
  try { home.useImap(imap); await run(home, imap, await home.start()); } finally { await imap.close(); }
});
const withGmail = (run) => withMail(async (home) => { const gmail = fakeGmail(); home.useGmail(gmail); await run(home, gmail, await home.start()); });
const rows = (s) => s.storage.sqliteDb.all("SELECT * FROM mail_messages ORDER BY date, id");
const folders = async (s) => (await s.getInboxes()).accounts[0].folders;
const folder = async (s, name) => (await folders(s)).find((f) => f.name === name);
const inFolder = async (s, name) => (await s.getMessages({ folderId: (await folder(s, name)).id })).map((m) => m.subject);
const view = async (s, virtualFolder) => (await s.getMessages({ virtualFolder })).map((m) => m.subject);
const later = async (s, run) => { const { now } = s.sync, at = Date.now() + 6 * 60_000; s.sync.now = () => at; try { return await run(); } finally { s.sync.now = now; } };
const LIST_STATUS = "IMAP4rev1 SPECIAL-USE LIST-EXTENDED LIST-STATUS MOVE UIDPLUS CONDSTORE NAMESPACE";

test("folder names in any alphabet are read and written", () => {
  for (const [path, name] of [["Entw&APw-rfe", "Entwürfe"], ["&ZeVnLIqe-", "日本語"], ["R&-D", "R&D"], ["&2D3eAA-", "😀"]]) { assert.equal(readFolderPath(path), name); assert.equal(writeFolderPath(name), path); }
  assert.equal(readFolderPath("AT&T and &x"), "AT&T and &x", "not written properly: shown as it is");
});

for (const [what, capabilities] of [["a server that tells of all folders at once", LIST_STATUS], ["one that must be asked about each", "IMAP4rev1 SPECIAL-USE MOVE UIDPLUS CONDSTORE"], ["a very simple one", "IMAP4rev1"]]) {
  test(`R12: ${what}: own folders by name, spam apart, and a mail moved elsewhere is there once`, () => withImap(async (home, imap, s) => {
    imap.make("Work/B&APw-cher");
    imap.make("Shared", "\\Noselect");
    imap.put("INBOX", rawMail({ id: "a", subject: "in" }));
    imap.put("Work", rawMail({ id: "b", subject: "work" }));
    imap.put("Work/B&APw-cher", rawMail({ id: "c", subject: "books" }));
    imap.put("Junk", rawMail({ id: "d", subject: "junk" }));
    imap.put("Drafts", rawMail({ id: "e", subject: "unfinished" }));
    await s.syncAccount("acc_1");
    assert.deepEqual((await folders(s)).map((f) => f.name), ["Inbox", "Sent", "Drafts", "Archive", "Spam", "Trash", "Work", "Work / Bücher"]);
    assert.deepEqual([await inFolder(s, "Work"), await inFolder(s, "Work / Bücher")], [["work"], ["books"]]);
    assert.deepEqual([await view(s, "all-inboxes"), await view(s, "spam"), await view(s, "archive"), await view(s, "drafts")], [["in"], ["junk"], [], ["unfinished"]]);
    const { unified, accounts: [account] } = await s.getInboxes();
    assert.deepEqual([unified.allInboxesUnread, account.unreadCount, (await folder(s, "Work")).unreadCount], [1, 1, 1]);
    assert.equal(home.notices.length, 0);

    // Another program moves mails: out of the folder, into it, and from one to the other.
    imap.move("Work", 1, "INBOX");
    imap.move("INBOX", 1, "Work/B&APw-cher");
    await s.syncAccount("acc_1");
    assert.deepEqual([(await rows(s)).length, await view(s, "all-inboxes"), await inFolder(s, "Work"), (await inFolder(s, "Work / Bücher")).sort()], [5, ["work"], [], ["books", "in"]]);
    imap.move("Work/B&APw-cher", 1, "Work");
    imap.put("Work", rawMail({ id: "f", subject: "filed by a rule" }));
    await later(s, () => s.syncAccount("acc_1"));
    assert.deepEqual([(await rows(s)).length, (await inFolder(s, "Work")).sort(), await inFolder(s, "Work / Bücher")], [6, ["books", "filed by a rule"], ["in"]]);
    assert.ok(!home.notices.some((n) => /filed/u.test(n.text)), "no notice for a folder of one's own");

    // Gone from the server: spam and drafts go here too, other mails stay.
    imap.remove("Junk", 1); imap.remove("Drafts", 1); imap.remove("Work", 2);
    await s.syncAccount("acc_1", { all: true });
    assert.deepEqual([await view(s, "spam"), await view(s, "drafts"), await view(s, "archive"), (await inFolder(s, "Work")).length], [[], [], ["books"], 1]);
  }, { capabilities }));
}

test("R12: folders that change nothing cost nothing", () => withImap(async (home, imap, s) => {
  for (let i = 0; i < 20; i += 1) imap.make(`F${i}`);
  await s.syncAccount("acc_1");
  imap.commands.length = 0;
  await s.syncAccount("acc_1");
  assert.equal(imap.commands.filter((c) => c.startsWith("SELECT")).length, 0);
}, { capabilities: LIST_STATUS }));

test("R12: a folder renamed elsewhere keeps its mails, once; a removed one leaves them here", () => withImap(async (home, imap, s) => {
  imap.put("Work", rawMail({ id: "a", subject: "work" }));
  await s.syncAccount("acc_1");
  imap.rename("Work", "Office");
  await s.syncAccount("acc_1");
  assert.deepEqual([(await rows(s)).length, await inFolder(s, "Office"), await folder(s, "Work")], [1, ["work"], undefined]);
  imap.folders.delete("Office");
  await s.syncAccount("acc_1");
  assert.deepEqual([await view(s, "archive"), await view(s, "all-inboxes"), await folder(s, "Office")], [["work"], [], undefined]);
}));

test("R12: folders other people share and those that repeat mails are left out", () => withImap(async (home, imap, s) => {
  imap.put("Everything", rawMail({ id: "a" })); imap.put("Other Users/ben/Plans", rawMail({ id: "b" }));
  await s.syncAccount("acc_1");
  assert.equal((await rows(s)).length, 0);
  assert.ok(!(await folders(s)).some((f) => /Every|Star|ben/u.test(f.name)));
}, { capabilities: LIST_STATUS, folders: { ...STANDARD, Everything: "\\All", Star: "\\Flagged", "Other Users/ben/Plans": "" }, namespace: '(("" "/")) (("Other Users/" "/")) NIL' }));

test("R13: a folder that can't be read keeps nobody away", () => withImap(async (home, imap, s) => {
  imap.plan.closed = "Work";
  imap.put("INBOX", rawMail({ id: "a", subject: "in" })); imap.make("Zoo"); imap.put("Zoo", rawMail({ id: "b", subject: "zoo" })); imap.put("Work", rawMail({ id: "c", subject: "work" }));
  await s.syncAccount("acc_1");
  assert.deepEqual([await view(s, "all-inboxes"), await inFolder(s, "Zoo"), await inFolder(s, "Work")], [["in"], ["zoo"], []]);
  imap.plan.closed = null;
  await s.syncAccount("acc_1", { all: true });
  assert.deepEqual(await inFolder(s, "Work"), ["work"]);
}));

test("spam never joins a conversation, and a search finds it only in Spam", () => withImap(async (home, imap, s) => {
  imap.put("INBOX", rawMail({ id: "a", subject: "Plan zebra" }));
  imap.put("Junk", rawMail({ id: "b", subject: "Re: Plan zebra", headers: "In-Reply-To: <a@example.test>" }));
  await s.syncAccount("acc_1");
  const [inbox] = await home.inbox(s);
  assert.equal((await s.getThread(inbox.threadId)).length, 1);
  assert.deepEqual((await s.searchMail({ search: "zebra" })).messages.map((m) => m.subject), ["Plan zebra"]);
  assert.deepEqual((await s.searchMail({ search: "zebra", virtualFolder: "spam" })).messages.map((m) => m.subject), ["Re: Plan zebra"]);
}));

test("M9, M11: to a folder, to spam and back, on the server; not to another account; the rest of the conversation in folders stays", () => withImap(async (home, imap, s) => {
  imap.put("INBOX", rawMail({ id: "a", subject: "Plan" }));
  imap.put("INBOX", rawMail({ id: "b", subject: "Re: Plan", headers: "In-Reply-To: <a@example.test>" }));
  imap.put("Work", rawMail({ id: "c", subject: "Re: Plan (work)", headers: "In-Reply-To: <a@example.test>" }));
  await s.syncAccount("acc_1");
  const work = await folder(s, "Work"), id = async (subject) => (await rows(s)).find((r) => r.subject === subject).id;
  await s.moveMessages([await id("Re: Plan")], "archive", { includeThread: true });
  assert.deepEqual(["INBOX", "Archive", "Work"].map((f) => imap.folders.get(f).mails.length), [0, 2, 1]);
  assert.equal((await s.moveMessages([await id("Plan")], work.id)).success, true);
  await s.moveMessages([await id("Re: Plan")], "spam");
  assert.deepEqual(["Archive", "Work", "Junk"].map((f) => imap.folders.get(f).mails.length), [0, 2, 1]);
  const inWork = await s.getMessages({ folderId: work.id });
  assert.deepEqual([inWork.map((m) => m.threadCount), await view(s, "spam"), await view(s, "archive")], [[2], ["Re: Plan"], []], "one conversation of two mails");
  await s.syncAccount("acc_1", { all: true });
  assert.equal((await rows(s)).length, 3);
  await s.moveMessages([await id("Re: Plan")], "inbox");
  assert.deepEqual([imap.folders.get("INBOX").mails.length, await view(s, "all-inboxes")], [1, ["Re: Plan"]]);
  // Trash and back: to where it was.
  await s.deleteMessage(await id("Plan"));
  assert.equal(imap.folders.get("Trash").mails.length, 1);
  await s.restoreMessages([await id("Plan")]);
  assert.deepEqual([imap.folders.get("Work").mails.length, (await s.getMessages({ folderId: work.id })).map((m) => m.threadCount), await view(s, "all-inboxes")], [2, [2], ["Re: Plan"]]);
  const other = await s.storage.upsertFolder({ id: "folder_x", accountId: "acc_1x", name: "X", path: "X", role: "server" }).catch(() => null);
  if (!other) { await s.storage.upsertAccount({ id: "acc_1x", label: "x", email: "x@example.test" }); await s.storage.upsertFolder({ id: "folder_x", accountId: "acc_1x", name: "X", path: "X", role: "server" }); }
  const refused = await s.moveMessages([await id("Re: Plan")], "folder_x");
  assert.deepEqual([refused.success, refused.failed[0].reason.code, await view(s, "all-inboxes")], [false, "OTHER_ACCOUNT", ["Re: Plan"]]);
}));

test("a mail a rule copied into a folder is shown once in its conversation", () => withImap(async (home, imap, s) => {
  imap.put("INBOX", rawMail({ id: "a", subject: "Plan" })); imap.put("Work", rawMail({ id: "a", subject: "Plan" }));
  await s.syncAccount("acc_1");
  assert.equal((await rows(s)).length, 2);
  const [mail] = await home.inbox(s);
  assert.deepEqual((await s.getThread(mail.threadId)).map((m) => m.folderId), ["inbox"]);
}));

test("M10: a new folder is on the server, with any name; it goes only when it is empty; every refusal is said", () => withImap(async (home, imap, s) => {
  await s.syncAccount("acc_1");
  const made = await s.createFolder("acc_1", "Bücher & Co");
  assert.ok(imap.folders.has("INBOX.B&APw-cher &- Co"));
  assert.equal(made.name, "Bücher & Co");
  assert.equal((await s.createFolder("acc_1", "bücher & co")).id, made.id, "asked for again: the same one");
  await assert.rejects(s.createFolder("acc_1", "v1.2"), { code: "MAIL_FOLDER_NAME" });
  await assert.rejects(s.createFolder("acc_1", "  "), { code: "MAIL_FOLDER_NAME" });
  await s.syncAccount("acc_1");
  assert.ok(await folder(s, "Bücher & Co"));
  imap.put("INBOX.B&APw-cher &- Co", rawMail({ id: "a" }));
  await assert.rejects(s.deleteFolder(made.id), { code: "MAIL_FOLDER_NOT_EMPTY", message: /not empty/u });
  imap.remove("INBOX.B&APw-cher &- Co", 1);
  await s.deleteFolder(made.id);
  assert.deepEqual([imap.folders.has("INBOX.B&APw-cher &- Co"), await folder(s, "Bücher & Co")], [false, undefined]);
  await imap.down();
  await assert.rejects(s.createFolder("acc_1", "Later"), { code: "MAIL_OFFLINE", message: /Try again when you're connected/u });
  assert.equal(await folder(s, "Later"), undefined);
}, { capabilities: LIST_STATUS, separator: ".", namespace: '(("INBOX." ".")) NIL NIL', folders: { INBOX: "", "INBOX.Sent": "\\Sent", "INBOX.Trash": "\\Trash" } }));

for (const capabilities of [LIST_STATUS, "IMAP4rev1"]) {
  test(`M12: Trash and Spam are emptied for good, there and here (${capabilities.length > 20 ? "UIDPLUS" : "simple server"})`, () => withImap(async (home, imap, s) => {
    imap.put("Trash", rawMail({ id: "a" })); imap.put("Trash", rawMail({ id: "b" })); imap.put("Junk", rawMail({ id: "c" })); imap.put("INBOX", rawMail({ id: "d" }));
    await s.syncAccount("acc_1");
    assert.deepEqual(await s.emptyFolder({ folder: "trash" }), { success: true, deleted: 2, problems: [] });
    assert.deepEqual(["Trash", "Junk", "INBOX"].map((f) => imap.folders.get(f).mails.length), [0, 1, 1]);
    assert.equal((await rows(s)).length, 2);
    await imap.down();
    const res = await s.emptyFolder({ folder: "spam", accountId: "acc_1" });
    assert.deepEqual([res.success, res.deleted, res.problems[0].code, (await rows(s)).length], [false, 0, "MAIL_OFFLINE", 2], "what the server did not delete stays");
  }, { capabilities }));
}

for (const capabilities of [LIST_STATUS, "IMAP4rev1"]) {
  test(`M12: Delete Permanently deletes that conversation on the server too, and nothing else (${capabilities.length > 20 ? "UIDPLUS" : "simple server"})`, () => withImap(async (home, imap, s) => {
    imap.put("Trash", rawMail({ id: "a", subject: "Old" })); imap.put("Trash", rawMail({ id: "b", subject: "Kept" })); imap.put("INBOX", rawMail({ id: "c" }));
    await s.syncAccount("acc_1");
    const old = (await s.getMessages({ virtualFolder: "trash" })).find((m) => m.subject === "Old");
    const res = await s.deleteThread(old.threadId, true, [old.id]);
    assert.deepEqual([res.success, res.deleted, res.failed], [true, [old.id], []]);
    assert.deepEqual(["Trash", "INBOX"].map((f) => imap.folders.get(f).mails.length), [1, 1]);
    await s.syncAccount("acc_1", { all: true });
    assert.deepEqual((await s.getMessages({ virtualFolder: "trash" })).map((m) => m.subject), ["Kept"]);
    await imap.down();
    const kept = await s.batchDeleteMessages([(await s.getMessages({ virtualFolder: "trash" }))[0].id], true);
    assert.deepEqual([kept.success, kept.deleted, kept.waiting, kept.failed.length], [false, [], undefined, 1], "and that is not called deleted");
    assert.deepEqual((await s.getMessages({ virtualFolder: "trash" })).map((m) => m.subject), ["Kept"], "without a connection it stays in Trash");
  }, { capabilities }));
}

test("M12: a mail the server doesn't delete stays in Trash and is named", () => withImap(async (home, imap, s) => {
  imap.put("Trash", rawMail({ id: "a", subject: "Old" }));
  await s.syncAccount("acc_1");
  const [old] = await s.getMessages({ virtualFolder: "trash" });
  s.sync.empty = async () => ({ deleted: 0, ids: [], refused: [] });
  const res = await s.batchDeleteMessages([old.id], true);
  assert.deepEqual([res.success, res.deleted, res.failed.map((f) => [f.subject, f.reason.code])], [false, [], [["Old", "STILL_IN_TRASH"]]]);
  assert.equal((await s.getMessages({ virtualFolder: "trash" })).length, 1);
}));

const withSending = (run, options) => withImap(async (home, imap, s) => {
  const smtp = await fakeSmtp();
  home.creds = { ...home.creds, smtpPort: smtp.port };
  const { accountProviderRegistry } = await import("../src/server/accounts/AccountProviderRegistry.js");
  accountProviderRegistry.getProvider("imap-test")._ca = imap.ca + smtp.ca;
  try { await run(home, imap, s, smtp); } finally { await smtp.close(); }
}, options);
const letter = { accountId: "acc_1", to: ["ana@example.test"], bcc: ["hid@example.test"], subject: "Grüße", bodyText: "Hallo", attachments: [{ filename: "a.txt", dataBase64: "aGk=" }] };
const soon = async (s, run) => { const { now } = s.sync, at = Date.now() + 15_000; s.sync.now = () => at; try { return await run(); } finally { s.sync.now = now; } };

test("W10: a sent mail is on the server's Sent once, whole, with its date", () => withSending(async (home, imap, s) => {
  const res = await s.sendMail({ ...letter });
  assert.equal(res.success, true);
  await s.syncAccount("acc_1");
  assert.equal(imap.folders.get("Sent").mails.length, 0, "first the server has a moment to do it itself");
  for (let i = 0; i < 3; i += 1) await soon(s, () => s.syncAccount("acc_1"));
  const [kept, ...more] = imap.folders.get("Sent").mails;
  assert.equal(more.length, 0);
  const mail = await s.getMessage(res.messageId);
  assert.match(kept.raw, /^Bcc: .*hid@example\.test/mu); assert.match(kept.raw, /filename="a\.txt"/u); assert.ok(kept.flags.has("\\Seen"));
  assert.equal(Date.parse(/^Date: (.*)$/mu.exec(kept.raw)[1]), Math.floor(Date.parse(mail.date) / 1000) * 1000);
  assert.deepEqual([(await home.sent(s)).length, mail.providerMessageId], [1, `7.${kept.uid}/Sent`]);
  // It is that mail from now on: starred here is starred there.
  await s.setFlags(mail.id, { starred: true });
  assert.ok(kept.flags.has("\\Flagged"));
}));

test("W10: a server that keeps sent mail itself, a lost answer, and no connection: once all the same", () => withSending(async (home, imap, s, smtp) => {
  const first = await s.sendMail({ ...letter });
  const { messageIdHeader } = await s.getMessage(first.messageId);
  imap.put("Sent", `Message-ID: ${messageIdHeader}\nFrom: me@example.test\nTo: ana@example.test\nSubject: x\n\nHallo`);
  await soon(s, () => s.syncAccount("acc_1"));
  assert.deepEqual([imap.folders.get("Sent").mails.length, (await home.sent(s)).length], [1, 1]);
  await s.sendMail({ ...letter, subject: "two" });
  imap.plan.dropAfterAppend = true;
  await assert.rejects(soon(s, () => s.syncAccount("acc_1")));
  await soon(s, () => s.syncAccount("acc_1"));
  assert.deepEqual([imap.folders.get("Sent").mails.length, (await home.sent(s)).length], [2, 2]);
  assert.equal(smtp.taken.length, 2);
}, { capabilities: "IMAP4rev1" }));

test("W10: a server that refuses the copy is said once, and the mail stays in Sent here", () => withSending(async (home, imap, s) => {
  await s.sendMail({ ...letter });
  imap.plan.refuse = { APPEND: "[OVERQUOTA] full" };
  for (let i = 0; i < 8; i += 1) await soon(s, () => s.syncAccount("acc_1"));
  assert.equal(home.notices.length, 1);
  assert.match(home.notices[0].title, /copy for its Sent folder/u);
  assert.match(home.notices[0].text, /mailbox on the mail server is full/u);
  assert.doesNotMatch(home.notices[0].text, /tries again/u);
  assert.equal((await home.sent(s)).length, 1);
}));

test("W10: Gmail read over IMAP keeps sent mail itself", () => withSending(async (home, imap, s) => {
  await s.sendMail({ ...letter });
  await soon(s, () => s.syncAccount("acc_1"));
  assert.ok(!imap.commands.some((c) => c.startsWith("APPEND")));
}, { capabilities: "IMAP4rev1 SPECIAL-USE MOVE UIDPLUS X-GM-EXT-1" }));

test("R12, M9-M12 on Gmail: labels are folders a mail can have besides the inbox", () => withGmail(async (home, gmail, s) => {
  const work = gmail.addLabel("Work/Clients");
  gmail.put({ id: "a", subject: "both", labels: ["INBOX", "UNREAD", work], quiet: true });
  gmail.put({ id: "b", subject: "filed", labels: [work], quiet: true });
  gmail.put({ id: "c", subject: "junk", labels: ["SPAM", "UNREAD"], quiet: true });
  await s.syncAccount("acc_1");
  const name = "Work / Clients";
  assert.deepEqual([(await inFolder(s, name)).sort(), await view(s, "all-inboxes"), await view(s, "spam"), (await folder(s, name)).unreadCount], [["both", "filed"], ["both"], ["junk"], 1]);
  // Changed elsewhere.
  gmail.label("b", [], [work]);
  const fresh = gmail.addLabel("New");
  gmail.label("b", [fresh]);
  gmail.put({ id: "d", subject: "more junk", labels: ["SPAM", "UNREAD"] });
  await s.syncAccount("acc_1");
  assert.deepEqual([await inFolder(s, name), await inFolder(s, "New"), (await view(s, "spam")).sort()], [["both"], ["filed"], ["junk", "more junk"]]);
  assert.equal(home.notices.length, 0);
  // Done here.
  const made = await s.createFolder("acc_1", "Bücher");
  await s.moveMessages(["gmsg_a"], made.id);
  assert.deepEqual(gmail.mails.get("a").labelIds.filter((l) => l !== "UNREAD").sort(), [work, gmail.labels.at(-1).id].sort());
  assert.deepEqual([await inFolder(s, "Bücher"), await view(s, "all-inboxes")], [["both"], []]);
  await s.moveMessages(["gmsg_c"], "inbox");
  assert.deepEqual([gmail.mails.get("c").labelIds.includes("SPAM"), await view(s, "all-inboxes")], [false, ["junk"]]);
  await s.moveMessages(["gmsg_c"], "spam");
  assert.ok(gmail.mails.get("c").labelIds.includes("SPAM"));
  await s.syncAccount("acc_1");
  assert.deepEqual([await inFolder(s, "Bücher"), (await view(s, "spam")).length], [["both"], 2]);
  await s.deleteFolder(made.id);
  assert.deepEqual([await folder(s, "Bücher"), (await s.getMessage("gmsg_a")).subject], [undefined, "both"]);
  assert.deepEqual(await s.emptyFolder({ folder: "spam" }), { success: true, deleted: 2, problems: [] });
  await assert.rejects(s.createFolder("acc_1", "work/clients").then((f) => { if (f.name === name) throw Object.assign(new Error("same"), { code: "SAME" }); }), { code: "SAME" });
}));

test("R12 on Gmail: mails that were here before Mail knew labels get theirs, also after a long time away", () => withGmail(async (home, gmail, s) => {
  const work = gmail.addLabel("Work");
  gmail.put({ id: "a", subject: "one", labels: ["INBOX", work], quiet: true }); gmail.put({ id: "b", subject: "two", quiet: true });
  await s.syncAccount("acc_1");
  const state = await s.storage.syncState("acc_1");
  await s.storage.sqliteDb.run("DELETE FROM mail_message_folders");
  await s.storage.keepSyncState("acc_1", { ...state, labels: undefined });
  await s.syncAccount("acc_1");
  assert.deepEqual(await inFolder(s, "Work"), ["one"]);
  gmail.mails.get("a").labelIds = ["INBOX"]; gmail.mails.get("b").labelIds.push(work);
  gmail.historyId = 9000; gmail.oldestHistory = 8000;
  await s.syncAccount("acc_1");
  assert.deepEqual(await inFolder(s, "Work"), ["two"]);
}));

test("M12: Empty Trash also takes the mails of an account that was removed; one account's Trash leaves the others alone", () => withImap(async (home, imap, s) => {
  for (const [id, accountId, flags] of [["old", "acc_gone", { trashed: true }], ["kept", "acc_gone", {}], ["mine", "acc_1", { trashed: true }]]) {
    await s.storage.upsertMessage({ id, accountId, folderId: "inbox", subject: id, bodyText: "x", from: { address: "ana@example.test" }, flags });
  }
  assert.deepEqual(await s.emptyFolder({ folder: "trash", accountId: "acc_1" }), { success: true, deleted: 1, problems: [] });
  assert.deepEqual((await rows(s)).map((m) => m.id).sort(), ["kept", "old"]);
  home.listUnread = true;
  assert.deepEqual(await s.emptyFolder({ folder: "trash" }).then((r) => [r.deleted, r.problems.map((p) => p.code)]), [0, ["ACCOUNTS_UNREAD"]], "missing in a list that was not read whole is not removed");
  home.listUnread = false;
  assert.deepEqual((await s.getInboxes()).emptiable, { trash: { total: 1, onlyHere: 1 }, spam: { total: 0, onlyHere: 0 } });
  assert.deepEqual(await s.emptyFolder({ folder: "trash" }), { success: true, deleted: 1, problems: [] });
  assert.deepEqual([(await rows(s)).map((m) => m.id), await view(s, "trash")], [["kept"], []]);
}));

test("M12: of a conversation only what is in Trash is deleted for good; with nothing there it moves to Trash", () => withImap(async (home, imap, s) => {
  for (const [folder, id] of [["INBOX", "in"], ["Sent", "out"], ["Trash", "old"]]) imap.put(folder, rawMail({ id, subject: "Talk" }));
  await s.syncAccount("acc_1");
  await s.storage.sqliteDb.run("UPDATE mail_messages SET thread_id = 'th_talk'");
  s.storage.messages.clear();
  const threadId = "th_talk", count = () => ["INBOX", "Sent", "Trash"].map((f) => imap.folders.get(f).mails.length);
  assert.equal((await rows(s)).length, 3);
  const [old] = await s.getTrashedThread(threadId);
  assert.equal((await s.deleteThread(threadId, true, ["another"])).count, 0, "what was not asked about stays");
  assert.deepEqual(count(), [1, 1, 1]);
  await assert.rejects(s.deleteThread(threadId, true), (error) => error.code === "MAILS_NOT_NAMED" && error.message.includes(old.id), "nobody was asked, and it doesn't say which");
  assert.deepEqual([await s.countForGood({ threadId }), count()], [[old.id], [1, 1, 1]]);
  await s.moveMessages([(await rows(s)).find((m) => m.id !== old.id).id], "trash"); // after the question
  const before = count(), first = await s.deleteThread(threadId, true);
  assert.deepEqual([first.deleted, count()[2]], [[old.id], before[2] - 1], "only what the question counted");
  const [late] = await s.getTrashedThread(threadId);
  await s.countForGood({ threadId }); await s.restoreMessages([late.id]);
  assert.equal((await s.deleteThread(threadId, true)).count, 0, "restored after the question: it stays");
  const moved = await s.deleteThread(threadId, true);
  assert.deepEqual([moved.permanent, moved.trashed, count()], [false, true, [0, 0, 2]], "nothing was in Trash: all of it can still be restored");
}));

test("M12: a question that found nothing in Trash never ends in a deletion for good", () => withImap(async (home, imap, s) => {
  for (const [folder, id] of [["INBOX", "in"], ["Sent", "out"]]) imap.put(folder, rawMail({ id, subject: "Talk" }));
  await s.syncAccount("acc_1");
  await s.storage.sqliteDb.run("UPDATE mail_messages SET thread_id = 'th_talk'");
  s.storage.messages.clear();
  assert.deepEqual(await s.countForGood({ threadId: "th_talk" }), []);
  await s.moveMessages([(await rows(s))[0].id], "trash"); // while the question is open
  const res = await s.deleteThread("th_talk", true);
  assert.deepEqual([res.permanent, res.trashed, res.failed], [false, true, []]);
  await s.syncAccount("acc_1", { all: true });
  assert.deepEqual([(await rows(s)).length, (await s.getTrashedThread("th_talk")).length], [2, 2], "every mail is still there");
  assert.deepEqual(["INBOX", "Sent", "Trash"].map((f) => imap.folders.get(f).mails.length), [0, 0, 2]);
}));

test("M12: without a connection nothing is called deleted for good", () => withImap(async (home, imap, s) => {
  imap.put("INBOX", rawMail({ id: "a", subject: "Plan" }));
  await s.syncAccount("acc_1");
  const [{ id }] = await rows(s);
  await imap.down();
  await assert.rejects(s.deleteMessage(id, true), (error) => error.code === "MAIL_PROVIDER_REFUSED" && /not deleted for good\. It is in Trash/u.test(error.message));
  assert.deepEqual((await s.getMessages({ virtualFolder: "trash" })).map((m) => m.id), [id]);
}));

test("M9: a mail is not moved to a folder that is gone, and stays where it was", () => withImap(async (home, imap, s) => {
  imap.put("INBOX", rawMail({ id: "a", subject: "in" }));
  await s.syncAccount("acc_1");
  const [mail] = await rows(s), res = await s.moveMessages([mail.id], "no-such-folder");
  assert.deepEqual([res.success, res.count, res.moved, res.localOnly, res.failed.map((f) => f.reason.code)], [false, 0, [], [], ["FOLDER_GONE"]]);
  assert.deepEqual(await view(s, "all-inboxes"), ["in"]);
}));
