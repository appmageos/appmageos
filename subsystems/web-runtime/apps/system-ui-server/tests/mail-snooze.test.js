// Snooze (Mail usage.md M16), with the real service and database.
import { test } from "node:test";
import assert from "node:assert/strict";
import { withMail } from "./helpers/mail-service.js";
import { fakeImap, rawMail } from "./helpers/fake-imap.js";

const HOUR = 3_600_000, inHours = (h) => new Date(Date.now() + h * HOUR).toISOString();
const STANDARD = { INBOX: "", Sent: "\\Sent", Archive: "\\Archive", Trash: "\\Trash", Junk: "\\Junk", Drafts: "\\Drafts" };
const mail = (id, hours, more = {}) => ({ id, accountId: "acc_1", threadId: `t_${id}`, folderId: "inbox", subject: id, from: { name: "Ann", address: "ann@example.test" }, to: [], date: inHours(-hours), flags: { unread: true }, ...more });
const view = async (s, virtualFolder, more = {}) => (await s.getMessages({ virtualFolder, ...more })).map((m) => m.subject);

test("M16: a snoozed conversation is out of the inbox and its count until its time, then on top, with one notice", () => withMail(async (home) => {
  const s = await home.start();
  await s.storage.upsertMessage(mail("old", 48)); await s.storage.upsertMessage(mail("old 2", 47, { threadId: "t_old" })); await s.storage.upsertMessage(mail("new", 1));
  const res = await s.snoozeMails({ messageIds: ["old"], until: inHours(3) });
  assert.equal(res.count, 2, "the whole conversation");
  assert.deepEqual([await view(s, "inbox"), await view(s, "snoozed", { groupByThread: false }), (await s.getInboxes()).unified.allSnoozed], [["new"], ["old 2", "old"], 2]);
  assert.equal(await s.storage.unreadInInbox("acc_1"), 1);
  assert.deepEqual((await s.getMessages({ search: "from:ann", groupByThread: false })).length, 3, "a search still finds it");
  await s.wakeSnoozed(Date.now() + 2 * HOUR);
  assert.deepEqual([await view(s, "inbox"), home.notices.length], [["new"], 0]);
  await s.wakeSnoozed(Date.now() + 3.1 * HOUR);
  assert.deepEqual([(await view(s, "inbox")).at(-1), await view(s, "inbox", { groupByThread: true }), await view(s, "snoozed")], ["new", ["old 2", "new"], []]);
  assert.deepEqual([home.notices.length, home.notices[0].data.threadId], [1, "t_old"]);
  await s.wakeSnoozed(Date.now() + 4 * HOUR);
  assert.equal(home.notices.length, 1);
  clearTimeout(s._snoozeTimer);
}));

test("M16: it comes back after a restart; one that was archived meanwhile does not, and gives no notice", () => withMail(async (home) => {
  const s = await home.start();
  await s.storage.upsertMessage(mail("a", 5)); await s.storage.upsertMessage(mail("b", 6));
  await s.snoozeMails({ messageIds: ["a", "b"], until: inHours(1) });
  await s.moveMessages(["b"], "archive");
  clearTimeout(s._snoozeTimer); await s.storage.close();
  const next = await home.start();
  await next.wakeSnoozed(Date.now() + 24 * HOUR);
  assert.deepEqual([await view(next, "inbox"), await view(next, "archive"), home.notices.length], [["a"], ["b"], 1]);
  clearTimeout(next._snoozeTimer);
}));

test("M16: back now, and what can't be snoozed", () => withMail(async (home) => {
  const s = await home.start();
  await s.storage.upsertMessage(mail("a", 5)); await s.storage.upsertMessage(mail("gone", 6, { folderId: "archive", flags: { archived: true } }));
  await s.snoozeMails({ messageIds: ["a"], until: inHours(1) });
  await s.snoozeMails({ messageIds: ["a"], until: null });
  assert.deepEqual([await view(s, "inbox"), home.notices.length], [["a"], 0]);
  await assert.rejects(s.snoozeMails({ messageIds: ["gone"], until: inHours(1) }), { code: "MAIL_SNOOZE_NONE" });
  await assert.rejects(s.snoozeMails({ messageIds: ["a"], until: inHours(-1) }), { code: "MAIL_SEND_TIME" });
  clearTimeout(s._snoozeTimer);
}));

test("M16: a check of the mail server neither ends a snooze nor moves the mail there", () => withMail(async (home) => {
  const imap = await fakeImap({ folders: STANDARD });
  try {
    home.useImap(imap);
    const s = await home.start();
    imap.put("INBOX", rawMail({ id: "a", subject: "a" }));
    await s.syncAccount("acc_1");
    await s.snoozeMails({ messageIds: [(await home.inbox(s))[0].id], until: inHours(1) });
    imap.put("INBOX", rawMail({ id: "b", subject: "b" }));
    await s.syncAccount("acc_1", { all: true });
    assert.deepEqual([await view(s, "inbox"), await view(s, "snoozed"), imap.folders.get("INBOX").mails.length], [["b"], ["a"], 2]);
    clearTimeout(s._snoozeTimer);
  } finally { await imap.close(); }
}));
