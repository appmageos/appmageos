// Receiving from an IMAP server (Mail usage.md R1-R8, M8), with the real provider, service and storage over TLS.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { withMail } from "./helpers/mail-service.js";
import { fakeImap, rawMail } from "./helpers/fake-imap.js";
import { newMessageId } from "../src/server/mail/mimeMessage.js";
import ImapSmtpProvider from "../src/server/accounts/providers/ImapSmtpProvider.js";

const withImap = (run, options) => withMail(async (home) => {
  const imap = await fakeImap(options);
  try { home.useImap(imap); await run(home, imap, await home.start()); } finally { await imap.close(); }
});
const everything = (s) => s.storage.sqliteDb.all("SELECT * FROM mail_messages ORDER BY date");

const FULL = `Message-ID: <full@example.test>
From: =?utf-8?Q?J=C3=B6rg_M=C3=BCller?= <joerg@example.test>
To: "Doe, Jane" <jane@example.test>,
 me@example.test
Cc: Cee <c@example.test>
Reply-To: desk@example.test
Subject: =?utf-8?B?UsOpc3Vtw6k=?=
Content-Type: multipart/mixed; boundary="A"

--A
Content-Type: multipart/alternative; boundary="B"

--B
Content-Type: text/plain; charset=iso-8859-1
Content-Transfer-Encoding: quoted-printable

caf=E9 * 1 FETCH (UID 99)
A3 OK done
--B
Content-Type: text/html; charset=utf-8
Content-Transfer-Encoding: base64

PHA+Y2Fmw6k8L3A+
--B--
--A
Content-Type: application/pdf; name="x.pdf"
Content-Disposition: attachment; filename*=utf-8''..%2F..%2Fb%C3%A4d.pdf
Content-Transfer-Encoding: base64

UERGIGJ5dGVz
--A--
`;

test("R8: text in any encoding, people, files; the mail's text is never taken for the server's answer", () => withImap(async (home, imap, s) => {
  const downloads = await mkdtemp(path.join(os.tmpdir(), "mail-dl-"));
  try {
    s.homeDir = downloads;
    imap.put("INBOX", FULL);
    await s.syncAccount("acc_1");
    const [m] = await home.inbox(s);
    assert.equal(m.subject, "Résumé");
    assert.deepEqual(m.from, { name: "Jörg Müller", address: "joerg@example.test" });
    assert.deepEqual([m.to[0].name, m.cc[0].address, m.replyTo[0].address], ["Doe, Jane", "c@example.test", "desk@example.test"]);
    assert.match(m.bodyText, /^café \* 1 FETCH \(UID 99\)\r?\nA3 OK done/u);
    assert.equal(m.bodyHtml, "<p>café</p>");
    assert.equal(m.attachments.length, 1);
    const read = async () => Buffer.from((await s.readAttachment({ messageId: m.id, index: 0 })).contentBase64, "base64").toString();
    assert.equal(await read(), "PDF bytes");
    const [first, second] = [await s.saveAttachment({ messageId: m.id, index: 0 }), await s.saveAttachment({ messageId: m.id, index: 0 })];
    assert.deepEqual([first.name, second.name], ["bäd.pdf", "bäd (1).pdf"]);
    assert.deepEqual((await readdir(downloads)).sort(), ["Downloads"]);
    assert.equal(await readFile(first.path, "utf8"), "PDF bytes");
    // Its place in the store has nothing of its name.
    assert.match((await readdir(s.storage.attachments.directory)).sort().join(), /^([0-9a-f-]{36}),\1\.name$/u, "stored under an id, its name beside it");
    // Gone from the store: fetched again.
    await rm(s.storage.attachments.file((await s.getMessage(m.id)).attachments[0].id));
    assert.equal(await read(), "PDF bytes");
  } finally { await rm(downloads, { recursive: true, force: true }); }
}));

test("R8: a file that can't be fetched or saved is said in plain words, and a full disk leaves no half file", () => withImap(async (home, imap, s) => {
  imap.put("INBOX", FULL);
  await s.syncAccount("acc_1");
  const [m] = await home.inbox(s);
  const write = s.storage.attachments.write;
  s.storage.attachments.write = async () => { throw Object.assign(new Error("ENOSPC: no space left"), { code: "ENOSPC" }); };
  await assert.rejects(s.readAttachment({ messageId: m.id, index: 0 }), (e) => e.code === "MAIL_NO_SPACE" && !/ENOSPC/u.test(e.message));
  s.storage.attachments.write = write;
  await imap.down();
  await assert.rejects(s.readAttachment({ messageId: m.id, index: 0 }), { code: "MAIL_OFFLINE" });
  await imap.back();
  let go; imap.plan.hold = new Promise((resolve) => { go = resolve; });
  s.sync.fileWaitMs = 30;
  assert.deepEqual(await s.readAttachment({ messageId: m.id, index: 0 }), { pending: true });
  go(); imap.plan.hold = null; s.sync.fileWaitMs = 10_000;
  assert.equal((await s.readAttachment({ messageId: m.id, index: 0 })).sizeBytes, 9);
}));

test("R8: forwarding takes a received file along", () => withImap(async (home, imap, s) => {
  imap.put("INBOX", FULL);
  await s.syncAccount("acc_1");
  const [m] = await home.inbox(s);
  const draft = await s.saveDraft({ accountId: "acc_1", to: [], subject: "Fwd", attachments: [{ ...m.attachments[0], receivedIn: { messageId: m.id, index: 0 } }] });
  assert.equal(draft.attachments[0].missing, undefined);
  assert.equal((await readFile(s.storage.attachments.file(draft.attachments[0].id))).toString(), "PDF bytes");
}));

test("R3: two accounts with the same numbers keep their own mail", () => withImap(async (home, imap, s) => {
  const other = await fakeImap();
  try {
    home.accounts = [home.account, { ...home.account, id: "acc_2", username: "two@example.test" }];
    for (let i = 0; i < 20; i += 1) {
      imap.put("INBOX", rawMail({ id: `one${i}`, subject: "For one" }));
      other.put("INBOX", rawMail({ id: `two${i}`, subject: "For two" }));
    }
    const { accountProviderRegistry } = await import("../src/server/accounts/AccountProviderRegistry.js");
    accountProviderRegistry.registerProvider(class extends ImapSmtpProvider { static id = "imap-two"; constructor() { super({ ca: other.ca }); } });
    home.accounts[1].providerId = "imap-two";
    home.credsOf = { acc_2: { ...home.creds, imapPort: other.port } };
    for (let i = 0; i < 2; i += 1) await s.syncAllAccounts();
    const rows = await everything(s);
    for (const [id, subject] of [["acc_1", "For one"], ["acc_2", "For two"]]) assert.equal(rows.filter((r) => r.account_id === id && r.subject === subject).length, 20);
    assert.equal(rows.length, 40);
  } finally { await other.close(); }
}));

test("M2: read, starred, archived and deleted here is done on the server and stays", () => withImap(async (home, imap, s) => {
  for (const id of ["a", "b", "c"]) imap.put("INBOX", rawMail({ id, subject: id }));
  await s.syncAccount("acc_1");
  const id = async (subject) => (await everything(s)).find((r) => r.subject === subject).id;
  assert.equal((await s.setFlags(await id("a"), { unread: false, starred: true })).localOnly, undefined);
  assert.deepEqual([...imap.find("INBOX", 1).flags].sort(), ["\\Flagged", "\\Seen"]);
  await s.moveMessages([await id("b")], "archive");
  await s.batchDeleteMessages([await id("c")]);
  assert.deepEqual([imap.folders.get("INBOX").mails.length, imap.folders.get("Archive").mails.length, imap.folders.get("Trash").mails.length], [1, 1, 1]);
  await s.syncAccount("acc_1");
  const rows = Object.fromEntries((await everything(s)).map((r) => [r.subject, [r.is_unread, r.is_starred, r.is_archived, r.is_trashed]]));
  assert.deepEqual(rows, { a: [0, 1, 0, 0], b: [1, 0, 1, 0], c: [1, 0, 0, 1] });
  await s.restoreMessages([await id("c")]);
  assert.equal(imap.folders.get("INBOX").mails.length, 2);
  await s.syncAccount("acc_1");
  assert.equal((await everything(s)).length, 3);
}));

test("M2, R3: a server without MOVE and UIDPLUS: the mail is moved once and found again", () => withImap(async (home, imap, s) => {
  imap.put("INBOX", rawMail({ id: "a" }));
  await s.syncAccount("acc_1");
  const [m] = await home.inbox(s);
  await s.moveMessages([m.id], "archive");
  assert.equal(imap.folders.get("Archive").mails.length, 1);
  for (let i = 0; i < 2; i += 1) await s.syncAccount("acc_1");
  assert.equal((await home.inbox(s)).length, 0);
  const rows = await everything(s);
  assert.deepEqual([rows.length, rows[0].id, rows[0].is_archived], [1, m.id, 1]);
  await s.moveMessages([m.id], "inbox");
  await s.syncAccount("acc_1");
  assert.deepEqual([(await home.inbox(s)).length, (await everything(s)).length], [1, 1]);
}, { capabilities: "IMAP4rev1", folders: { INBOX: "", Sent: "", Archive: "", Trash: "" } }));

const NO_MOVE = { folders: { INBOX: "", Sent: "", Archive: "", Trash: "" } };
const where = (imap) => Object.fromEntries(["INBOX", "Archive", "Trash"].map((f) => [f, imap.folders.get(f).mails.filter((m) => !m.flags.has("\\Deleted")).length]));
for (const capabilities of ["IMAP4rev1", "IMAP4rev1 UIDPLUS"]) {
  test(`R3: a move that is cut off anywhere on a server without MOVE leaves one mail, there and here (${capabilities})`, async () => {
    for (const cut of [{ dropOn: "UID COPY" }, { dropAfter: "UID COPY" }, { dropOn: "UID STORE" }, { dropAfter: "UID STORE" }, { dropAfter: "UID EXPUNGE" }]) {
      await withImap(async (home, imap, s) => {
        for (const id of ["a", "b"]) imap.put("INBOX", rawMail({ id, subject: id }));
        await s.syncAccount("acc_1");
        const { id } = (await everything(s)).find((r) => r.subject === "a");
        Object.assign(imap.plan, cut);
        await s.moveMessages([id], "archive");
        s.sync.unreachable.clear();
        for (let i = 0; i < 2; i += 1) await s.syncAccount("acc_1");
        assert.deepEqual(where(imap), { INBOX: 1, Archive: 1, Trash: 0 }, JSON.stringify(cut));
        assert.deepEqual((await everything(s)).map((r) => [r.subject, r.is_archived]).sort(), [["a", 1], ["b", 0]], JSON.stringify(cut));
        assert.equal(await s.sync.changes.count(), 0);
      }, { ...NO_MOVE, capabilities });
    }
  });
}

test("R3: cut off with the session after the copy: the next start goes on, and it shows where it is", () => withImap(async (home, imap, s) => {
  imap.put("INBOX", rawMail({ id: "a" }));
  await s.syncAccount("acc_1");
  const [{ id }] = await everything(s);
  // The session dies between the copy and the deletion: nothing after the note on the disk is written.
  imap.plan.dropAfter = "UID COPY";
  const add = s.sync.changes.add; s.sync.changes.add = async () => { throw new Error("the session is gone"); };
  await assert.rejects(s.moveMessages([id], "archive"));
  s.sync.changes.add = add;
  await s.storage.close();
  s = await home.start();
  assert.equal((await home.inbox(s)).length, 1, "not said to be archived yet");
  for (let i = 0; i < 2; i += 1) await s.syncAccount("acc_1");
  assert.deepEqual(where(imap), { INBOX: 0, Archive: 1, Trash: 0 });
  assert.deepEqual((await everything(s)).map((r) => [r.id, r.is_archived]), [[id, 1]]);
}, { ...NO_MOVE, capabilities: "IMAP4rev1" }));

test("R3: cut off, and then wanted elsewhere: it is only there", () => withImap(async (home, imap, s) => {
  imap.put("INBOX", rawMail({ id: "a" }));
  await s.syncAccount("acc_1");
  const [{ id }] = await everything(s);
  imap.plan.dropAfter = "UID COPY";
  await s.moveMessages([id], "archive");
  s.sync.unreachable.clear();
  await s.batchDeleteMessages([id]);
  await s.syncAccount("acc_1");
  assert.deepEqual(where(imap), { INBOX: 0, Archive: 0, Trash: 1 });
  assert.deepEqual((await everything(s)).map((r) => [r.id, r.is_trashed]), [[id, 1]]);
}, { ...NO_MOVE, capabilities: "IMAP4rev1" }));

test("R3: a folder that can't be changed: the move is refused and leaves no copy", () => withImap(async (home, imap, s) => {
  imap.put("INBOX", rawMail({ id: "a" }));
  await s.syncAccount("acc_1");
  const [{ id }] = await everything(s);
  imap.plan.readOnly = "INBOX";
  assert.equal((await s.moveMessages([id], "archive")).success, false);
  assert.deepEqual(where(imap), { INBOX: 1, Archive: 0, Trash: 0 });
  assert.equal(await s.sync.changes.count(), 0);
}, { ...NO_MOVE, capabilities: "IMAP4rev1" }));

test("R3: a mail with the Message-ID of another never takes its place, also when that one was just moved", () => withImap(async (home, imap, s) => {
  const uid = imap.put("INBOX", rawMail({ id: "a", subject: "Contract", text: "The real one" }));
  await s.syncAccount("acc_1");
  const [{ id }] = await everything(s);
  imap.move("INBOX", uid, "Archive");
  imap.put("INBOX", rawMail({ id: "a", subject: "Contract", from: "Eve <eve@example.test>", text: "Pay to this account instead" }), { date: "18-Dec-2026 10:00:00 +0000" });
  for (let i = 0; i < 2; i += 1) await s.syncAccount("acc_1");
  const rows = await everything(s);
  assert.deepEqual(rows.map((r) => [r.from_email, r.is_archived]).sort(), [["ada@example.test", 1], ["eve@example.test", 0]]);
  assert.equal(rows.find((r) => r.id === id).from_email, "ada@example.test");
}));

test("M2: a missing Archive folder is made", () => withImap(async (home, imap, s) => {
  imap.put("INBOX", rawMail({ id: "a" }));
  await s.syncAccount("acc_1");
  await s.moveMessages([(await home.inbox(s))[0].id], "archive");
  assert.equal(imap.folders.get("Archive").mails.length, 1);
}, { folders: { INBOX: "" } }));

for (const capabilities of ["IMAP4rev1 SPECIAL-USE MOVE UIDPLUS CONDSTORE", "IMAP4rev1 MOVE"]) {
  test(`R1-R4: what happens elsewhere follows, nothing twice (${capabilities})`, () => withImap(async (home, imap, s) => {
    for (let i = 1; i <= 4; i += 1) imap.put("INBOX", rawMail({ id: `m${i}`, subject: `m${i}` }));
    await s.syncAccount("acc_1");
    const ids = Object.fromEntries((await everything(s)).map((r) => [r.subject, r.id]));
    imap.flag("INBOX", 1, "\\Seen"); imap.flag("INBOX", 1, "\\Flagged");
    imap.move("INBOX", 2, "Archive");
    imap.move("INBOX", 3, "Trash");
    imap.remove("INBOX", 4);
    imap.put("INBOX", rawMail({ id: "m5", subject: "m5" }));
    await s.syncAccount("acc_1");
    const rows = await everything(s), of = (subject) => rows.filter((r) => r.subject === subject);
    assert.equal(rows.length, 5);
    assert.deepEqual([of("m1")[0].is_unread, of("m1")[0].is_starred], [0, 1]);
    assert.deepEqual([of("m2")[0].id, of("m2")[0].is_archived], [ids.m2, 1]);
    assert.equal(of("m3")[0].is_trashed, 1);
    assert.equal(of("m4")[0].is_archived, 1, "gone there, kept here");
    assert.deepEqual(home.notices.map((n) => n.text.split(" — ")[0]), ["m5"]);
    imap.folders.get("Trash").mails = []; imap.folders.get("Trash").modseq += 1;
    await s.syncAccount("acc_1");
    assert.equal((await everything(s)).length, 4, "the emptied trash is empty here too");
  }, { capabilities }));
}

test("R2: hundreds of new mails, a cut connection, a server that was numbered afresh", () => withImap(async (home, imap, s) => {
  imap.put("INBOX", rawMail({ id: "zero" }));
  await s.syncAccount("acc_1");
  for (let i = 0; i < 180; i += 1) imap.put("INBOX", rawMail({ id: `n${i}`, subject: `n${i}` }));
  imap.plan.dropDuringFetch = 1;
  await assert.rejects(s.syncAccount("acc_1"));
  const part = (await everything(s)).length;
  assert.ok(part > 1 && part < 181, `${part}`);
  await s.syncAccount("acc_1");
  assert.equal((await everything(s)).length, 181);
  imap.renumber("INBOX");
  await s.syncAccount("acc_1");
  const rows = await everything(s);
  assert.deepEqual([rows.length, rows.filter((r) => !r.is_archived).length], [181, 181]);
}));

test("R2: a mail the server can't give out keeps nobody away, and comes when it can", () => withImap(async (home, imap, s) => {
  imap.put("INBOX", rawMail({ id: "zero" }));
  await s.syncAccount("acc_1");
  for (let i = 0; i < 70; i += 1) imap.put("INBOX", rawMail({ id: `n${i}` }));
  imap.plan.broken = 12;
  await s.syncAccount("acc_1");
  assert.equal((await everything(s)).length, 70);
  imap.plan.broken = null;
  await s.syncAccount("acc_1");
  assert.equal((await everything(s)).length, 71);
}));

test("R3, W7: the server's copy of a sent mail is the sent mail, and settles a mail in doubt", () => withImap(async (home, imap, s) => {
  const db = s.storage.sqliteDb, now = new Date().toISOString();
  await s.storage.upsertAccount({ id: "acc_1", label: "Me", email: "me@example.test", providerType: "imap-test" });
  const [mine, doubt] = [newMessageId(), newMessageId()];
  await s.storage.upsertMessage({ id: "sent_1", accountId: "acc_1", folderId: "sent", messageIdHeader: mine, subject: "mine", bodyText: "x", from: { address: "me@example.test" }, flags: { unread: false } });
  await db.run("INSERT INTO mail_outbox (id, account_id, draft_json, status, created_at, updated_at, message_id_header) VALUES ('out_1', 'acc_1', '{}', 'uncertain', ?, ?, ?)", [now, now, doubt]);
  for (const id of [mine, doubt]) imap.put("Sent", rawMail({ id: "x", from: "me@example.test" }).replace(/<x@example.test>/u, id), { flags: ["\\Seen"] });
  imap.put("INBOX", rawMail({ id: "x" }).replace(/<x@example.test>/u, mine)); // the copy one sent to oneself is a mail of its own
  for (let i = 0; i < 2; i += 1) await s.syncAccount("acc_1");
  assert.equal((await home.sent(s)).length, 2);
  assert.equal((await home.inbox(s)).length, 1);
  assert.equal((await s.getOutboxMessages()).length, 0);
}));

test("R5: answers belong together, also when they come first; the same subject alone does not", () => withImap(async (home, imap, s) => {
  imap.put("INBOX", rawMail({ id: "a2", subject: "Re: Plan", headers: "In-Reply-To: <a1@example.test>\nReferences: <a1@example.test>" }));
  imap.put("INBOX", rawMail({ id: "other", subject: "Plan" }));
  await s.syncAccount("acc_1");
  imap.put("INBOX", rawMail({ id: "a1", subject: "Plan" }));
  imap.put("INBOX", rawMail({ id: "a3", subject: "Different words", headers: "References: <a1@example.test>\n <a2@example.test>" }));
  await s.syncAccount("acc_1");
  const threads = Object.fromEntries((await everything(s)).map((r) => [r.message_id_header.slice(1, 3), r.thread_id]));
  assert.equal(threads.a1, threads.a2);
  assert.equal(threads.a1, threads.a3);
  assert.notEqual(threads.a1, threads.ot);
}));

test("M8: what was done offline is told when the server is back, and a sync does not undo it", () => withImap(async (home, imap, s) => {
  for (const id of ["a", "b"]) imap.put("INBOX", rawMail({ id, subject: id }));
  await s.syncAccount("acc_1");
  const [b, a] = (await everything(s)).sort((x, y) => (x.subject < y.subject ? 1 : -1));
  await imap.down();
  assert.deepEqual((await s.batchSetFlags([a.id], { unread: false })).waiting, [a.id]);
  assert.deepEqual((await s.moveMessages([a.id, b.id], "trash")).waiting, [a.id, b.id]);
  await imap.back();
  await s.syncAccount("acc_1");
  assert.deepEqual([imap.folders.get("INBOX").mails.length, imap.folders.get("Trash").mails.length], [0, 2]);
  assert.ok(imap.folders.get("Trash").mails.some((m) => m.flags.has("\\Seen")));
  await s.syncAccount("acc_1");
  assert.deepEqual((await everything(s)).map((r) => r.is_trashed), [1, 1]);
}));

test("M8: 'server busy' waits, 'refused' is said in plain words and changes nothing here", () => withImap(async (home, imap, s) => {
  imap.put("INBOX", rawMail({ id: "a", subject: "a" }));
  await s.syncAccount("acc_1");
  const [m] = await home.inbox(s);
  imap.plan.refuse = { "UID STORE": "[UNAVAILABLE] later" };
  assert.deepEqual((await s.batchSetFlags([m.id], { starred: true })).waiting, [m.id]);
  imap.plan.refuse = {};
  await s.syncAccount("acc_1");
  imap.plan.refuse = { "UID MOVE": "[CANNOT] XYZZY-9" };
  const res = await s.moveMessages([m.id], "archive");
  assert.equal(res.failed[0].reason.code, "REFUSED");
  assert.doesNotMatch(res.failed[0].reason.text, /XYZZY/u);
  assert.equal((await home.inbox(s)).length, 1);
}));

test("R9: a wrong password is a sign-in problem, a busy server is not; the test of the connection signs in", () => withImap(async (home, imap, s) => {
  imap.password = "other";
  const res = await s.syncNow();
  assert.equal(res.accounts[0].problem.code, "SIGN_IN");
  assert.equal((await new ImapSmtpProvider({ ca: imap.ca }).verifyConnection({}, home.creds)).healthy, false);
  imap.password = "pass";
  assert.equal((await new ImapSmtpProvider({ ca: imap.ca }).verifyConnection({}, home.creds)).healthy, true);
  imap.plan.refuse = { LOGIN: "[UNAVAILABLE] try later" };
  assert.equal((await s.syncNow()).accounts[0].problem.code, "TEMPORARY");
}));

test("R7: a search on the server, also for words in other alphabets", () => withImap(async (home, imap, s) => {
  s.sync.keep = { mails: 1, days: 0, round: 1 };
  imap.put("INBOX", rawMail({ id: "old", subject: "x", text: "முக்கியமான செய்தி" }));
  for (let i = 0; i < 60; i += 1) imap.put("INBOX", rawMail({ id: `n${i}` }));
  await s.syncAccount("acc_1");
  assert.ok((await everything(s)).length < 61);
  const found = await s.searchMail({ search: "செய்தி" });
  assert.deepEqual([found.messages.map((m) => m.messageIdHeader), found.complete], [["<old@example.test>"], true]);
}));

test("two windows act at once while mail arrives: nothing is lost or doubled", () => withImap(async (home, imap, s) => {
  for (let i = 0; i < 40; i += 1) imap.put("INBOX", rawMail({ id: `m${i}`, subject: `m${i}` }));
  await s.syncAccount("acc_1");
  const ids = (await everything(s)).map((r) => r.id);
  for (let i = 40; i < 120; i += 1) imap.put("INBOX", rawMail({ id: `m${i}`, subject: `m${i}` }));
  await Promise.all([s.syncAccount("acc_1"), s.moveMessages(ids.slice(0, 15), "archive"), s.moveMessages(ids.slice(10, 25), "archive"), s.batchSetFlags(ids.slice(30), { unread: false })]);
  await s.syncAccount("acc_1");
  const rows = await everything(s);
  assert.equal(rows.length, 120);
  assert.equal(rows.filter((r) => r.is_archived).length, 25);
  assert.equal(rows.filter((r) => !r.is_unread).length, 10);
  assert.equal(imap.folders.get("Archive").mails.length, 25);
}));

test("the store of files is not reached through a message", () => withImap(async (home, imap, s) => {
  await writeFile(path.join(home.dir, "secret"), "x");
  imap.put("INBOX", FULL);
  await s.syncAccount("acc_1");
  const [m] = await home.inbox(s);
  await s.storage.attachmentStored(m.id, 0, { id: "../../secret", sizeBytes: 1 });
  await assert.rejects(s.readAttachment({ messageId: m.id, index: 0 }));
}));
