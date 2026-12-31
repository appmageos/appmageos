// Microsoft accounts (Mail usage.md R14 and the rules of every other account), with the real provider, service and storage against
// a mailbox at Microsoft on this computer.
import { test } from "node:test";
import assert from "node:assert/strict";
import { withMail } from "./helpers/mail-service.js";
import { fakeOutlook } from "./helpers/fake-outlook.js";

const withOutlook = (run, options) => withMail(async (home) => {
  const box = await fakeOutlook(options);
  home.useOutlook(box);
  try { await run(home, box, await home.start()); } finally { await box.close(); }
});
const rows = (s, more = "") => s.storage.sqliteDb.all(`SELECT * FROM mail_messages ${more}`);
const find = async (s, ref) => { const [r] = await s.storage.sqliteDb.all("SELECT id FROM mail_messages WHERE provider_message_id = ?", [ref]); return r ? s.getMessage(r.id) : null; };
const synced = (home) => home.events.filter(([e, p]) => e === "mail-changed" && p.action === "sync").length;

test("R14: the mails of every folder come, more than 50, with their text, people and state", () => withOutlook(async (home, box, s) => {
  const now = Date.now();
  for (let i = 0; i < 130; i += 1) box.put({ subject: `mail ${i}`, date: now - i * 60_000, quiet: true });
  const rich = box.put({ subject: "Rich", html: "<p>Hi <b>there</b></p>", from: "\"B, C\" <bc@example.test>", cc: ["x@example.test"], flagged: true, read: true, conversation: "conv", headers: [{ name: "References", value: "<a@b> <c@d>" }, { name: "In-Reply-To", value: "<c@d>" }], quiet: true });
  for (const folder of ["sentitems", "archive", "deleteditems", "junkemail", "drafts"]) box.put({ folder, subject: folder, quiet: true });
  await s.syncAccount("acc_1");
  assert.equal((await rows(s)).length, 136);
  assert.equal(home.notices.length, 0, "the first check tells of nothing");
  const m = await find(s, rich);
  assert.deepEqual([m.from.name, m.from.address, m.cc[0].address, m.flags.starred, m.flags.unread, m.inReplyTo, m.references], ["B, C", "bc@example.test", "x@example.test", true, false, "<c@d>", "<a@b> <c@d>"]);
  assert.match(m.bodyHtml, /<b>there<\/b>/u);
  const places = Object.fromEntries((await rows(s, "WHERE subject IN ('sentitems','archive','deleteditems','junkemail','drafts')")).map((r) => [r.subject, [r.folder_id, r.is_trashed, r.is_draft]]));
  assert.deepEqual(places, { sentitems: ["sent", 0, 0], archive: ["archive", 0, 0], deleteditems: ["inbox", 1, 0], junkemail: ["spam", 0, 0], drafts: ["drafts", 0, 1] });
}));

test("R1, R2: 130 new mails all arrive, once, with one notification; a check without news tells nobody", () => withOutlook(async (home, box, s) => {
  box.put({ quiet: true });
  await s.syncAccount("acc_1");
  for (let i = 0; i < 130; i += 1) box.put({ subject: `n ${i}` });
  await s.syncAccount("acc_1");
  assert.equal((await rows(s)).length, 131);
  assert.equal(home.notices.length, 1);
  assert.match(home.notices[0].title, /130/u);
  home.events.length = 0;
  await s.syncAccount("acc_1");
  assert.equal(synced(home), 0);
}, { pageSize: 40 }));

test("R2: when Microsoft no longer knows the mark, nothing that came meanwhile is missed and nothing doubled", () => withOutlook(async (home, box, s) => {
  for (let i = 0; i < 5; i += 1) box.put({ quiet: true, date: Date.now() - box.day * (i + 1) });
  await s.syncAccount("acc_1"); await s.syncAccount("acc_1");
  const read = box.put({ subject: "a" }); for (let i = 0; i < 60; i += 1) box.put();
  box.marksFrom = box.log.length + 1;
  await s.syncAccount("acc_1");
  assert.equal((await rows(s)).length, 66);
  box.marksFrom = 0;
  box.edit(read, { isRead: true });
  await s.syncAccount("acc_1");
  assert.equal((await find(s, read)).flags.unread, false);
}));

test("R2: a large folder is marked over several checks; new mail comes meanwhile", () => withOutlook(async (home, box, s) => {
  for (let i = 0; i < 90; i += 1) box.put({ quiet: true, date: Date.now() - box.day - i * 60_000 });
  await s.syncAccount("acc_1");
  assert.equal((await s.storage.syncState("acc_1")).marks["F-inbox"].done, false);
  const early = box.put({ subject: "early" });
  await s.syncAccount("acc_1");
  assert.ok(await find(s, early));
  assert.equal(home.notices.length, 1);
  for (let i = 0; i < 3; i += 1) await s.syncAccount("acc_1");
  assert.equal((await s.storage.syncState("acc_1")).marks["F-inbox"].done, true);
  box.edit(early, { isRead: true });
  await s.syncAccount("acc_1");
  assert.equal((await find(s, early)).flags.unread, false);
  assert.equal((await rows(s)).length, 91);
}, { pageSize: 10 }));

test("R2: a mailbox that is full can't be marked, and its new mail still comes", () => withOutlook(async (home, box, s) => {
  await s.syncAccount("acc_1"); await s.syncAccount("acc_1");
  box.full = true;
  const id = box.put();
  await s.syncAccount("acc_1");
  assert.ok(await find(s, id));
}));

test("R4: read, starred, moved, put back, thrown away and deleted elsewhere follow; the mail stays one", () => withOutlook(async (home, box, s) => {
  const [a, b, c, d, e, f] = Array.from({ length: 6 }, () => box.put({ quiet: true })), work = box.addFolder("Work");
  await s.syncAccount("acc_1");
  box.edit(a, { isRead: true, flagged: true });
  box.move(b, "archive"); box.move(c, "deleteditems"); box.remove(d); box.move(e, work); box.move(f, "junkemail");
  await s.syncAccount("acc_1");
  assert.deepEqual([(await find(s, a)).flags.unread, (await find(s, a)).flags.starred], [false, true]);
  assert.deepEqual([(await find(s, b)).folderId, (await find(s, b)).flags.archived], ["archive", true]);
  assert.equal((await find(s, c)).flags.trashed, true);
  assert.equal(await find(s, d), null);
  const folder = (await s.getInboxes()).folders?.find((x) => x.name === "Work") || [...s.storage.folders.values()].find((x) => x.name === "Work");
  assert.equal((await find(s, e)).folderId, folder.id);
  assert.equal((await find(s, f)).folderId, "spam");
  for (const id of [b, c, e, f]) box.move(id, "inbox");
  await s.syncAccount("acc_1");
  assert.equal((await home.inbox(s)).length, 5);
  assert.equal((await rows(s)).length, 5);
}));

test("R4: a mail moved into a folder that is not looked at in this check is asked for, not deleted", () => withOutlook(async (home, box, s) => {
  const folders = Array.from({ length: 14 }, (_, i) => box.addFolder(`F${i}`)), id = box.put({ quiet: true });
  await s.syncAccount("acc_1", { all: true });
  const row = await find(s, id);
  for (const f of folders) {
    box.move(id, f);
    // Ten folders are looked at in one check, so with fourteen it is seen in the second at the latest.
    // The one looked at longest ago comes first, so two checks must not fall in the same millisecond.
    for (let i = 0; i < 2; i += 1) { await new Promise((resolve) => setTimeout(resolve, 2)); await s.syncAccount("acc_1"); assert.equal((await find(s, id))?.id, row.id); }
    assert.equal((await find(s, id))?.id, row.id);
    assert.equal(s.storage.folders.get((await find(s, id)).folderId)?.path, f);
  }
}));

test("R4: a draft changed elsewhere has its new text here, and is no draft once it is sent there", () => withOutlook(async (home, box, s) => {
  const id = box.put({ folder: "drafts", text: "one", quiet: true });
  await s.syncAccount("acc_1");
  box.edit(id, { body: { contentType: "text", content: "two" } });
  await s.syncAccount("acc_1");
  assert.equal((await find(s, id)).bodyText, "two");
  box.mails.get(id).isDraft = false; box.move(id, "sentitems");
  await s.syncAccount("acc_1");
  const m = await find(s, id);
  assert.deepEqual([m.flags.draft, m.folderId], [false, "sent"]);
}));

test("M8: what is done here is done at Microsoft: read, star, archive, trash, back, spam and an own folder", () => withOutlook(async (home, box, s) => {
  const id = box.put({ quiet: true }), work = box.addFolder("Work");
  await s.syncAccount("acc_1");
  const row = await find(s, id), own = [...s.storage.folders.values()].find((x) => x.name === "Work");
  await s.setFlags(row.id, { unread: false, starred: true });
  assert.deepEqual([box.mails.get(id).isRead, box.mails.get(id).flagged], [true, true]);
  for (const [to, there] of [["archive", "F-archive"], ["trash", "F-deleteditems"], ["inbox", "F-inbox"], ["spam", "F-junkemail"], [own.id, work], ["inbox", "F-inbox"]]) {
    const res = await s.moveMessages([row.id], to);
    assert.equal(res.success, true, to);
    assert.equal(box.mails.get(id).folder, there);
    await s.syncAccount("acc_1");
    assert.equal((await rows(s)).length, 1);
  }
  assert.equal((await home.inbox(s)).length, 1);
}));

test("M8: without a connection a change waits and is made later; a mail that is gone there says so", () => withOutlook(async (home, box, s) => {
  const id = box.put({ quiet: true }), other = box.put({ quiet: true });
  await s.syncAccount("acc_1");
  const [row, lost] = [await find(s, id), await find(s, other)];
  await box.down();
  const res = await s.moveMessages([row.id], "archive");
  assert.deepEqual(res.waiting, [row.id]);
  await box.back();
  s.sync.unreachable.clear();
  await s.syncAccount("acc_1");
  assert.equal(box.mails.get(id).folder, "F-archive");
  box.remove(other);
  assert.equal((await s.moveMessages([lost.id], "archive")).failed[0].reason.code, "GONE");
}));

test("M8: an account that has no archive yet gets one, once", () => withOutlook(async (home, box, s) => {
  const ids = [box.put({ quiet: true }), box.put({ quiet: true })];
  await s.syncAccount("acc_1");
  for (const id of ids) assert.equal((await s.moveMessages([(await find(s, id)).id], "archive")).success, true);
  await s.syncAccount("acc_1", { all: true });
  assert.equal([...box.folders.values()].filter((f) => f.displayName === "Archive").length, 1);
  for (const id of ids) assert.equal((await find(s, id)).folderId, "archive");
}, { noArchive: true }));

test("R12: own folders with their full names; what lies in Deleted Items is trash; made, filled, emptied and removed from here", () => withOutlook(async (home, box, s) => {
  const work = box.addFolder("Work"), sub = box.addFolder("Clients", work), old = box.addFolder("Old", "deleteditems");
  const a = box.put({ folder: sub, quiet: true }), b = box.put({ folder: old, quiet: true });
  await s.syncAccount("acc_1", { all: true });
  const names = () => [...s.storage.folders.values()].filter((f) => f.role === "server").map((f) => f.name).sort();
  assert.deepEqual(names(), ["Work", "Work / Clients"]);
  assert.ok(await find(s, a));
  box.move(a, old); await s.syncAccount("acc_1");
  assert.equal((await find(s, a)).flags.trashed, true);
  const made = await s.createFolder("acc_1", "work/New");
  assert.equal(made.name, "Work / New");
  assert.equal(box.folders.get(made.path).parentFolderId, work);
  const c = box.put({ folder: made.path });
  await assert.rejects(s.deleteFolder(made.id), { code: "MAIL_FOLDER_NOT_EMPTY" });
  box.remove(c);
  await s.deleteFolder(made.id);
  assert.equal(box.folders.has(made.path), false);
  await assert.rejects(s.createFolder("acc_1", "Inbox"), { code: "MAIL_FOLDER_NAME" });
  box.put({ folder: "deleteditems" });
  assert.equal((await s.emptyFolder({ folder: "trash" })).success, true);
  assert.deepEqual([box.in("deleteditems").length, box.folders.has(old), box.mails.has(b)], [0, false, false]);
}));

test("R9: older mail comes on request, also when many mails have the same second, and says when there is no more", () => withOutlook(async (home, box, s) => {
  const long = Date.now() - 400 * box.day;
  for (let i = 0; i < 210; i += 1) box.put({ quiet: true, date: Date.now() - 40 * box.day - i * 60_000 });
  for (let i = 0; i < 120; i += 1) box.put({ quiet: true, date: long + (i % 900) });
  await s.syncAccount("acc_1");
  const before = (await rows(s)).length;
  assert.ok(before < 330);
  let last, turns = 0;
  do { last = await s.loadOlder({ accountId: "acc_1", virtualFolder: "all-inboxes" }); turns += 1; } while (!last.done && turns < 20);
  assert.equal(last.done, true);
  assert.equal((await rows(s)).length, 330);
}));

test("M3: search finds what is only at Microsoft, by word, person, subject, date and state, without spam", () => withOutlook(async (home, box, s) => {
  await s.syncAccount("acc_1");
  const old = Date.now() - 900 * box.day;
  const a = box.put({ subject: "Boat \"trip\"", from: "Zoe <zoe@example.test>", date: old, quiet: true });
  box.put({ subject: "Boat other", date: old, quiet: true }); box.put({ subject: "Boat spam", folder: "junkemail", date: old, quiet: true });
  const subjects = async (search) => (await s.searchMail({ search })).messages.map((m) => m.subject).sort();
  assert.deepEqual(await subjects("from:zoe subject:boat"), ["Boat \"trip\""]);
  assert.deepEqual(await subjects("boat"), ["Boat \"trip\"", "Boat other"]);
  assert.deepEqual(await subjects("boat -other"), ["Boat \"trip\""]);
  box.edit(a, { flagged: true });
  const again = await home.start();
  assert.equal((await again.searchMail({ search: "is:starred" })).problems.length, 0);
}));

test("R8: a file is fetched when it is wanted; a picture in the text belongs to its place; a forwarded mail is a file", () => withOutlook(async (home, box, s) => {
  const id = box.put({ html: "<p>x</p><img src=\"cid:pic1\">", quiet: true, files: [{ name: "../../a.pdf", contentType: "application/pdf", bytes: "PDF" }, { name: "p.png", contentType: "image/png", isInline: true, contentId: "pic1", bytes: "PNG" }, { name: "Old mail", kind: "itemAttachment", contentType: null, bytes: "From: x" }] });
  await s.syncAccount("acc_1");
  const m = await find(s, id);
  assert.deepEqual(m.attachments.map((a) => [a.filename, a.contentType, Boolean(a.inline), a.cid]), [["../../a.pdf", "application/pdf", false, undefined], ["p.png", "image/png", true, "pic1"], ["Old mail.eml", "message/rfc822", false, undefined]]);
  const stored = await s.sync.file(m, 0);
  const [file] = await s.storage.attachments.load([{ id: stored, filename: "a.pdf" }]);
  assert.equal(Buffer.from(file.dataBase64, "base64").toString(), "PDF");
}));

test("W4: a sent mail goes once with all its people and files, also large ones, and is one mail in Sent", () => withOutlook(async (home, box, s) => {
  box.ownMessageIds = true; box.dropsBcc = true;
  await s.syncAccount("acc_1");
  const provider = box.provider, big = Buffer.alloc(7_000_000, "x");
  const id = await s.storage.attachments.write("11111111-1111-4111-8111-111111111111", big).then(() => "11111111-1111-4111-8111-111111111111");
  const res = await s.sendMail({ accountId: "acc_1", to: ["ana@example.test"], bcc: ["Hid <hid@example.test>"], subject: "Plan", bodyText: "Hi", attachments: [{ filename: "small.txt", contentType: "text/plain", dataBase64: "aGk=" }, { id, filename: "big.bin", contentType: "application/octet-stream" }] });
  assert.equal(res.success, true, JSON.stringify(res));
  assert.equal(box.sent.length, 1);
  const [mail] = box.sent;
  assert.deepEqual([mail.bccRecipients[0].emailAddress.address, mail.files.map((f) => [f.name, f.bytes.length])], ["hid@example.test", [["small.txt", 2], ["big.bin", 7_000_000]]]);
  assert.equal(provider.sending.size, 0);
  await s.syncAccount("acc_1"); await s.syncAccount("acc_1");
  const all = await rows(s);
  assert.deepEqual(all.map((r) => [r.folder_id, r.is_draft]), [["sent", 0]]);
  assert.equal((await find(s, mail.id)).attachments.length, 2);
}));

test("W5: what fails before the last step was not sent, leaves no draft behind, and is sent once later", () => withOutlook(async (home, box, s) => {
  const letter = { accountId: "acc_1", to: ["ana@example.test"], subject: "Plan", bodyText: "Hi", attachments: [{ filename: "a", dataBase64: "aGk=" }] };
  box.next({ method: "POST", place: /attachments$/u, status: 500, json: { error: { code: "InternalServerError" } } });
  const res = await s.sendMail(letter);
  assert.deepEqual([res.success, res.reason.code, box.sent.length, box.in("drafts").length], [false, "TEMPORARY", 0, 0]);
  await s.outbox.flush({ now: true });
  assert.equal(box.sent.length, 1);
  box.next({ method: "POST", place: /send$/u, status: 403, json: { error: { code: "ErrorSendAsDenied", message: "not yours" } } });
  const no = await s.sendMail({ ...letter, subject: "two" });
  assert.deepEqual([no.reason.code, box.in("drafts").length], ["REFUSED", 0], "that is no reason to sign in again");
}));

test("W6: when the answer to \"send\" is lost, Mail looks: sent is sent, and otherwise nobody sends it twice", () => withOutlook(async (home, box, s) => {
  const letter = { accountId: "acc_1", to: ["ana@example.test"], subject: "Plan", bodyText: "Hi" };
  box.next({ method: "POST", place: /send$/u, drop: true, after: true });
  assert.equal((await s.sendMail(letter)).success, true);
  assert.equal(box.sent.length, 1);
  box.next({ method: "POST", place: /send$/u, drop: true });
  const res = await s.sendMail({ ...letter, subject: "two" });
  assert.deepEqual([res.status, res.reason.code], ["uncertain", "UNKNOWN"]);
  await s.outbox.flush({ now: true });
  assert.equal(box.sent.length, 1);
}));

test("W4: a file is never sent to another server than Microsoft's", () => withOutlook(async (home, box, s) => {
  box.uploadUrl = "https://files.example.test/upload/u0";
  const res = await s.sendMail({ accountId: "acc_1", to: ["ana@example.test"], subject: "Plan", bodyText: "Hi", attachments: [{ filename: "big", dataBase64: Buffer.alloc(3_500_000).toString("base64") }] });
  assert.deepEqual([res.success, box.sent.length, box.in("drafts").length], [false, 0, 0]);
}));

test("R7: a sign-in that ran out is renewed without a word; one that was taken back is said", () => withOutlook(async (home, box, s) => {
  await s.syncAccount("acc_1");
  box.expire();
  const id = box.put();
  await s.syncAccount("acc_1");
  assert.ok(await find(s, id));
  assert.equal(home.creds.refreshToken, box.refreshToken);
  box.expire(); box.revoked = true;
  await assert.rejects(s.syncAccount("acc_1"));
  assert.equal((await s.getInboxes()).accounts[0].problem.code, "SIGN_IN");
}));

test("R14: without a registration at Microsoft, Mail is told that such accounts can't be connected", () => withMail(async (home) => {
  const { accountProviderRegistry } = await import("../src/server/accounts/AccountProviderRegistry.js"), provider = accountProviderRegistry.getProvider("microsoft"), { clientId } = provider;
  home.account = null;
  const s = await home.start();
  try {
    provider.clientId = "";
    assert.deepEqual((await s.getInboxes()).notYet, { microsoft: "Microsoft accounts can't be connected yet." });
    provider.clientId = "an-id";
    assert.deepEqual((await s.getInboxes()).notYet, {});
  } finally { provider.clientId = clientId; }
}));
