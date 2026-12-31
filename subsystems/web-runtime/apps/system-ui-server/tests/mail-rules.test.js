// Rules (Mail usage.md M15), with the real service and a mail server of the test.
import { test } from "node:test";
import assert from "node:assert/strict";
import { withMail } from "./helpers/mail-service.js";
import { fakeImap, rawMail } from "./helpers/fake-imap.js";

const STANDARD = { INBOX: "", Sent: "\\Sent", Archive: "\\Archive", Trash: "\\Trash", Junk: "\\Junk", Drafts: "\\Drafts" };
const withImap = (run) => withMail(async (home) => {
  const imap = await fakeImap({ folders: { ...STANDARD, Shop: "" } });
  try { home.useImap(imap); const s = await home.start(); await s.syncAccount("acc_1"); await run(home, imap, s); } finally { await imap.close(); }
});
const from = (who, id, subject = id) => rawMail({ id, from: `${who} <${who}@example.test>`, subject });
const shop = async (s) => [...s.storage.folders.values()].find((f) => f.name === "Shop").id;
const view = async (s, query) => (await s.getMessages(query)).map((m) => m.subject).sort();

test("M15: a preview changes nothing; a rule moves new mails here and on the server, without a notice, and says what it did", () => withImap(async (home, imap, s) => {
  const folder = await shop(s);
  imap.put("INBOX", from("shop", "old"));
  await s.syncAccount("acc_1");
  const match = { from: "shop@example.test" }, seen = await s.previewRule({ match, folderId: folder });
  assert.deepEqual([seen.count, seen.messages.map((m) => m.subject), seen.search, await view(s, { virtualFolder: "inbox" })], [1, ["old"], "from:shop@example.test", ["old"]]);
  const rule = await s.saveRule({ match, move: folder, star: true });
  assert.deepEqual([rule.used, await view(s, { virtualFolder: "inbox" })], [0, ["old"]], "what is there is left alone unless asked");
  home.notices.length = 0;
  imap.put("INBOX", from("shop", "offer")); imap.put("INBOX", from("ann", "hello"));
  await s.syncAccount("acc_1");
  assert.deepEqual([await view(s, { virtualFolder: "inbox" }), await view(s, { folderId: folder }), home.notices.map((n) => n.title)], [["hello", "old"], ["offer"], ["ann"]]);
  assert.equal(imap.folders.get("Shop").mails.length, 1);
  const { done } = await s.getRules();
  assert.deepEqual(done.map(({ rule: name, subject, did, to, failed }) => [name, subject, did, to, failed]), [["from:shop@example.test", "offer", ["star", "move"], "Shop", undefined]]);
  assert.equal((await s.saveRule({ id: rule.id, match, move: folder, useNow: true })).used, 1);
  assert.deepEqual(await view(s, { folderId: folder }), ["offer", "old"]);
}));

test("M15: the first rule that moves a mail is the last for it; one that is off, or deleted, does nothing", () => withImap(async (home, imap, s) => {
  const a = await s.saveRule({ match: { from: "shop" }, move: "archive" });
  s.rules.now = () => Date.now() + 1000;
  await s.saveRule({ match: { subject: "offer" }, move: await shop(s), read: true });
  imap.put("INBOX", from("shop", "offer 1")); imap.put("INBOX", from("ann", "offer 2"));
  await s.syncAccount("acc_1");
  assert.deepEqual([await view(s, { virtualFolder: "archive" }), await view(s, { folderId: await shop(s) }), home.notices.length], [["offer 1"], ["offer 2"], 0]);
  await s.saveRule({ ...a, on: false });
  imap.put("INBOX", from("shop", "news"));
  await s.syncAccount("acc_1");
  assert.deepEqual(await view(s, { virtualFolder: "inbox" }), ["news"]);
  await s.deleteRule({ id: a.id });
  await assert.rejects(s.deleteRule({ id: a.id }), { code: "MAIL_RULE_GONE" });
}));

test("M15: a rule can't delete, send to Spam, or reach mails outside the inbox", () => withImap(async (home, imap, s) => {
  for (const move of ["trash", "spam", "inbox", "nowhere"]) await assert.rejects(s.saveRule({ match: { from: "x" }, move }), { code: "MAIL_RULE_FOLDER" });
  await assert.rejects(s.saveRule({ match: {}, read: true }), { code: "MAIL_RULE_EMPTY" });
  await assert.rejects(s.saveRule({ match: { from: "x" } }), { code: "MAIL_RULE_NOTHING" });
  for (const words of ["in:trash", "label:Shop", "x in:anywhere"]) {
    await assert.rejects(s.saveRule({ match: { words }, read: true }), { code: "MAIL_RULE_PLACE" });
    await assert.rejects(s.previewRule({ match: { words } }), { code: "MAIL_RULE_PLACE" });
  }
}));

test("M15: a rule whose folder is gone has stopped, also what else it does; it says so and can be switched off or deleted", () => withImap(async (home, imap, s) => {
  const folder = await shop(s);
  await s.saveRule({ match: { from: "shop" }, move: folder, star: true });
  await s.storage.deleteFolder(folder); s.storage.folders.delete(folder);
  imap.folders.delete("Shop");
  imap.put("INBOX", from("shop", "offer"));
  await s.syncAccount("acc_1");
  const { rules: [rule], done } = await s.getRules();
  assert.deepEqual([rule.folderGone, await view(s, { virtualFolder: "inbox" }), done], [true, ["offer"], []]);
  await assert.rejects(s.saveRule(rule), { code: "MAIL_RULE_FOLDER" });
  await s.saveRule({ id: rule.id, name: rule.name, match: rule.match, move: rule.move, read: rule.read, star: rule.star, on: false });
  assert.equal((await s.getRules()).rules[0].on, false, "it can be switched off as it is");
  await s.deleteRule({ id: rule.id });
}));

test("M15: a rule that says no mails is refused, and one already stored does nothing and stops no other", () => withImap(async (home, imap, s) => {
  for (const words of ['""', '" "', '-""', '"', ".", '-"."', "from:@", "larger:0", "-in:trash"]) await assert.rejects(s.saveRule({ match: { words }, move: "archive" }), { code: "MAIL_RULE_EMPTY" }, words);
  await assert.rejects(s.saveRule({ match: { from: '""', subject: "@" }, read: true }), { code: "MAIL_RULE_EMPTY" });
  await s.deleteRule({ id: (await s.saveRule({ match: { subject: "🎉" }, star: true })).id });
  await s.saveRule({ match: { words: "-offer" }, star: true });
  for (const [id, words] of [["a", '""'], ["b", "in:trash"]]) await s.storage.setSetting("", `rule:${id}`, JSON.stringify({ match: { words }, move: "archive", on: true, name: "old", created: "2031-01-01T00:00:00.000Z" }));
  imap.put("INBOX", from("ann", "hello"));
  await s.syncAccount("acc_1");
  assert.deepEqual([await view(s, { virtualFolder: "inbox" }), (await s.getRules()).done.map((d) => d.did)], [["hello"], [["star"]]]);
  const old = (await s.getRules()).rules.find((r) => r.id === "a");
  assert.equal(old.noMails, true);
  await s.saveRule({ id: "a", match: old.match, move: "archive", on: false });
  await s.deleteRule({ id: "a" });
}));

test("M15: all of a rule has to fit, also when its words name the same thing again; a search reads them the same way", () => withImap(async (home, imap, s) => {
  await s.saveRule({ match: { from: "ann", words: "from:bob" }, move: "archive" });
  await s.saveRule({ match: { subject: "bill", words: "subject:march" }, star: true });
  imap.put("INBOX", from("ann", "one")); imap.put("INBOX", from("bob", "two")); imap.put("INBOX", from("bob", "march bill")); imap.put("INBOX", from("ann", "april bill"));
  await s.syncAccount("acc_1");
  assert.deepEqual(await view(s, { virtualFolder: "inbox" }), ["april bill", "march bill", "one", "two"]);
  assert.deepEqual((await s.getRules()).done.map((d) => d.subject), ["march bill"]);
  assert.deepEqual(await view(s, { search: "from:ann from:bob" }), []);
  assert.deepEqual((await s.searchMail({ search: "subject:bill subject:march" })).messages.map((m) => m.subject), ["march bill"]);
  assert.deepEqual(await view(s, { search: "is:read is:unread" }), []);
}));

test("M15: Undo takes back what a rule did, and only that, here and on the server, once", () => withImap(async (home, imap, s) => {
  const folder = await shop(s);
  await s.saveRule({ match: { from: "shop" }, move: folder, read: true, star: true });
  for (const id of ["a", "b"]) imap.put("INBOX", from("shop", id));
  imap.put("INBOX", from("shop", "starred"), { flags: ["\\Flagged"] });
  await s.syncAccount("acc_1");
  assert.deepEqual(await view(s, { folderId: folder }), ["a", "b", "starred"]);
  const { done } = await s.getRules(), of = (subject) => done.find((d) => d.subject === subject);
  await s.undoRule({ id: of("a").id }); await s.undoRule({ id: of("starred").id });
  const back = Object.fromEntries((await s.getMessages({ virtualFolder: "inbox" })).map((m) => [m.subject, [m.flags.unread, m.flags.starred]]));
  assert.deepEqual(back, { a: [true, false], starred: [true, true] });
  await assert.rejects(s.undoRule({ id: of("a").id }), { code: "MAIL_RULE_UNDONE" });
  await s.moveMessages([of("b").messageId], "trash");
  await assert.rejects(s.undoRule({ id: of("b").id }), { code: "MAIL_RULE_MAIL_MOVED" });
  await assert.rejects(s.undoRule({ id: 9999 }), { code: "MAIL_RULE_UNDONE" });
  await s.syncAccount("acc_1", { all: true });
  assert.deepEqual([await view(s, { virtualFolder: "inbox" }), imap.folders.get("INBOX").mails.length], [["a", "starred"], 2], "the rule does not move it again");
  assert.equal((await s.getRules()).done.find((d) => d.subject === "a").undone, true);
}));
