// Blocked senders (Mail usage.md M14), with the real service and a mail server of the test.
import { test } from "node:test";
import assert from "node:assert/strict";
import { withMail } from "./helpers/mail-service.js";
import { fakeImap, rawMail } from "./helpers/fake-imap.js";

const STANDARD = { INBOX: "", Sent: "\\Sent", Archive: "\\Archive", Trash: "\\Trash", Junk: "\\Junk", Drafts: "\\Drafts" };
const withImap = (run) => withMail(async (home) => {
  const imap = await fakeImap({ folders: STANDARD });
  try { home.useImap(imap); await run(home, imap, await home.start()); } finally { await imap.close(); }
});
const pest = (id) => rawMail({ id, from: "Pest <PEST@example.test>", subject: id });
const view = async (s, virtualFolder) => (await s.getMessages({ virtualFolder })).map((m) => m.subject).sort();

test("M14: new mails of a blocked sender go to Spam, here and on the server, without a notice; others and the past stay", () => withImap(async (home, imap, s) => {
  imap.put("INBOX", pest("before"));
  await s.syncAccount("acc_1");
  await s.blockSender({ address: " Pest@Example.test " });
  assert.deepEqual([await view(s, "inbox"), (await s.getInboxes()).blocked], [["before"], ["pest@example.test"]]);
  home.notices.length = 0;
  imap.put("INBOX", pest("new"));
  imap.put("INBOX", rawMail({ id: "nice", from: "Not pest <notpest@example.test>", subject: "nice" }));
  await s.syncAccount("acc_1");
  assert.deepEqual([await view(s, "inbox"), await view(s, "spam")], [["before", "nice"], ["new"]]);
  assert.deepEqual([imap.folders.get("Junk").mails.length, imap.folders.get("INBOX").mails.length], [1, 2]);
  assert.deepEqual(home.notices.map((n) => n.title), ["Not pest"]);
  // Said Not Spam: the next check leaves it in the inbox.
  await s.moveMessages([(await s.getMessages({ virtualFolder: "spam" }))[0].id], "inbox");
  await s.syncAccount("acc_1");
  assert.deepEqual(await view(s, "inbox"), ["before", "new", "nice"]);
  await s.unblockSender({ address: "pest@example.test" });
  imap.put("INBOX", pest("after"));
  await s.syncAccount("acc_1");
  assert.ok((await view(s, "inbox")).includes("after"));
}));

test("M14: with alsoHere the ones in the inbox go too; one's own address and nonsense are refused", () => withImap(async (home, imap, s) => {
  imap.put("INBOX", pest("a")); imap.put("INBOX", rawMail({ id: "b", subject: "b" }));
  await s.syncAccount("acc_1");
  assert.equal((await s.blockSender({ address: "pest@example.test", alsoHere: true })).moved, 1);
  assert.deepEqual([await view(s, "inbox"), await view(s, "spam")], [["b"], ["a"]]);
  await assert.rejects(s.blockSender({ address: "ME@example.test" }), { code: "MAIL_BLOCK_OWN" });
  for (const address of ["x", "a b@example.test", "<a@example.test>"]) await assert.rejects(s.blockSender({ address }), { code: "MAIL_BLOCK_ADDRESS" });
}));

test("M14: a mail that was stored when Mail was closed is looked at after the next start", () => withImap(async (home, imap, s) => {
  await s.syncAccount("acc_1");
  await s.blockSender({ address: "pest@example.test" });
  imap.put("INBOX", pest("late"));
  s._sortArrived = async () => { throw new Error("closed"); };
  await assert.rejects(s.syncAccount("acc_1"));
  await s._sync?.stop(); await s.storage.close();
  const next = await home.start();
  assert.deepEqual(await view(next, "inbox"), ["late"]);
  await next.syncAccount("acc_1");
  assert.deepEqual([await view(next, "inbox"), await view(next, "spam")], [[], ["late"]]);
}));
