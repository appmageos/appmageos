// What Mail does by itself (usage.md W14, W17, M14-M16) through a restart, a lost connection and a changed clock: nothing is sent
// twice, too early or after it was taken back, and no mail is lost or moved again after a person put it back.
import { test } from "node:test";
import assert from "node:assert/strict";
import { withMail } from "./helpers/mail-service.js";
import { fakeSmtp } from "./helpers/fake-smtp.js";
import { fakeImap, rawMail } from "./helpers/fake-imap.js";

const HOUR = 3_600_000, STANDARD = { INBOX: "", Sent: "\\Sent", Archive: "\\Archive", Trash: "\\Trash", Junk: "\\Junk", Drafts: "\\Drafts", Shop: "" };
const inHours = (hours) => new Date(Date.now() + hours * HOUR).toISOString();
const letter = { accountId: "acc_1", to: ["ada@example.test"], subject: "Later", bodyText: "Hello" };
const withSmtp = (run) => withMail(async (home) => {
  const smtp = await fakeSmtp();
  try { home.useSmtp(smtp); await run(home, smtp, await home.start()); } finally { await smtp.close(); }
});
const withImap = (run) => withMail(async (home) => {
  const imap = await fakeImap({ folders: STANDARD });
  try { home.useImap(imap); const s = await home.start(); await s.syncAccount("acc_1"); await run(home, imap, s); clearTimeout(s._snoozeTimer); } finally { await imap.close(); }
});
/** The Outbox does its round when the clock is that many hours from now. */
const round = async (s, hours, options) => { s.outbox.now = () => Date.now() + hours * HOUR; await s.outbox.flush(options); };
const again = async (home, s) => { clearTimeout(s._snoozeTimer); await s._sync?.stop(); await s.storage.close(); return home.start(); };
const subjects = (imap, folder) => imap.folders.get(folder).mails.map((m) => /^Subject: (.*)$/mu.exec(m.raw)[1].trim());
const view = async (s, query) => (await s.getMessages(query)).map((m) => m.subject).sort();
const shop = (s) => [...s.storage.folders.values()].find((f) => f.name === "Shop").id;
const from = (who, id) => rawMail({ id, from: `${who} <${who}@example.test>`, subject: id });
/** Every mail of the server is in exactly one folder, here and there. */
const everywhere = (imap) => [...imap.folders.keys()].flatMap((name) => subjects(imap, name)).sort();

test("W17: a server that can't be reached at the chosen time does not lift the 12 hours, also after a restart", () => withSmtp(async (home, smtp, s) => {
  const { smtpPort } = home.creds, gone = () => { home.creds.smtpPort = 1; }, back = () => { home.creds.smtpPort = smtpPort; };
  await s.sendMail({ ...letter, subject: "short", sendAt: inHours(1) });
  await s.sendMail({ ...letter, subject: "long", sendAt: inHours(6) });
  gone(); await round(s, 1.1);
  assert.deepEqual((await s.getOutboxMessages()).map((m) => m.reason.code).sort(), ["LATER", "OFFLINE"]);
  const next = await again(home, s);
  await round(next, -5, { now: true });
  back(); await round(next, 0.5, { now: true });
  assert.equal(smtp.taken.length, 0, "the clock was put back: its time has not come");
  await round(next, 5);
  assert.deepEqual(smtp.taken.map((m) => /^Subject: (.*)$/mu.exec(m.raw)[1].trim()), ["short"], "four hours late it goes, once");
  gone(); await round(next, 6.1); await round(next, 7, { now: true });
  const last = await again(home, next);
  back(); await round(last, 30, { now: true }); await round(last, 31);
  const [left] = await last.getOutboxMessages();
  assert.deepEqual([smtp.taken.length, left?.status, left?.reason.code, Boolean(left?.reason.values.time)], [1, "failed", "LATE", true]);
  await last.retryOutbox({ id: left.id });
  assert.equal(smtp.taken.length, 2, "Send Now");
}));

test("W17 and W14: a mail that was being taken back when the session ended is a draft again and is never sent", () => withSmtp(async (home, smtp, s) => {
  await s.sendMail({ ...letter, subject: "later", sendAt: inHours(1) });
  await s.storage.sqliteDb.run("UPDATE mail_outbox SET status = 'editing'"); // Edit was pressed, and the power went
  const next = await again(home, s);
  await round(next, 2, { now: true }); await next.retryOutbox();
  assert.deepEqual([smtp.taken.length, (await next.getOutboxMessages()).length, (await home.drafts(next)).map((m) => m.subject)], [0, 0, ["later"]]);
}));

test("W17: a mail taken back while others are being sent does not go with them", () => withSmtp(async (home, smtp, s) => {
  let release; smtp.plan.holdMessage = new Promise((done) => { release = done; });
  await s.sendMail({ ...letter, subject: "first", sendAt: inHours(1) });
  const second = await s.sendMail({ ...letter, subject: "second", sendAt: inHours(1) });
  const going = round(s, 1.1);
  while ((await s.getOutboxMessages()).every((m) => m.status !== "sending")) await new Promise((done) => setTimeout(done, 5));
  const held = (await s.getOutboxMessages()).find((m) => m.status === "waiting");
  assert.equal((await s.editOutboxMessage(held.id)).success, true);
  release(); await going; await round(s, 2, { now: true });
  assert.equal(smtp.taken.length, 1);
  assert.equal((await home.drafts(s)).length, 1, second.outboxId);
}));

test("W17: the clock put forward and back again, with a restart between, sends once; a connection lost at the end is asked about", () => withSmtp(async (home, smtp, s) => {
  await s.sendMail({ ...letter, sendAt: inHours(3) });
  await round(s, 4);
  const next = await again(home, s);
  await round(next, -48); await round(next, 4, { now: true });
  assert.equal(smtp.taken.length, 1);
  await next.sendMail({ ...letter, subject: "Other", sendAt: inHours(3) });
  await round(next, -24, { now: true });
  assert.equal(smtp.taken.length, 1, "the clock is a day back: its time has not come");
  smtp.plan.dropAfterTaking = true;
  await round(next, 4);
  smtp.plan.dropAfterTaking = false;
  const last = await again(home, next);
  await round(last, 5, { now: true }); await round(last, 40, { now: true }); await last.retryOutbox();
  assert.deepEqual([smtp.taken.length, (await last.getOutboxMessages()).map((m) => m.status)], [2, ["uncertain"]]);
}));

test("W6: the clock put back does not keep a mail from its next try", () => withSmtp(async (home, smtp, s) => {
  const { smtpPort } = home.creds; home.creds.smtpPort = 1;
  s.outbox.now = () => Date.now() + 1000 * HOUR;
  await s.sendMail({ ...letter });
  home.creds.smtpPort = smtpPort;
  await round(s, 0);
  assert.equal(smtp.taken.length, 1);
}));

test("M16: two looks at the same moment give one notice; the clock put back brings nothing out of the inbox again", () => withImap(async (home, imap, s) => {
  imap.put("INBOX", from("ann", "a")); await s.syncAccount("acc_1"); home.notices.length = 0;
  await s.snoozeMails({ messageIds: [(await home.inbox(s))[0].id], until: inHours(2) });
  await Promise.all([s.wakeSnoozed(Date.now() + 3 * HOUR), s.wakeSnoozed(Date.now() + 3 * HOUR)]);
  assert.deepEqual([home.notices.length, await view(s, { virtualFolder: "inbox" })], [1, ["a"]]);
  const next = await again(home, s);
  await next.wakeSnoozed(Date.now() - 48 * HOUR); await next.syncAccount("acc_1", { all: true });
  assert.deepEqual([home.notices.length, await view(next, { virtualFolder: "inbox" }), await view(next, { virtualFolder: "snoozed" })], [1, ["a"], []]);
  clearTimeout(next._snoozeTimer);
}));

test("M14 and M15: a mail a person puts back in the inbox stays there, put back here or on a phone, also after a restart", () => withImap(async (home, imap, s) => {
  await s.blockSender({ address: "pest@example.test" });
  await s.saveRule({ match: { from: "shop" }, move: shop(s) });
  for (const id of ["p1", "p2"]) imap.put("INBOX", from("pest", id));
  for (const id of ["s1", "s2"]) imap.put("INBOX", from("shop", id));
  await s.syncAccount("acc_1");
  assert.deepEqual([subjects(imap, "Junk").sort(), subjects(imap, "Shop").sort(), subjects(imap, "INBOX")], [["p1", "p2"], ["s1", "s2"], []]);
  const ids = Object.fromEntries((await Promise.all([s.getMessages({ virtualFolder: "spam" }), s.getMessages({ folderId: shop(s) })])).flat().map((m) => [m.subject, m.id]));
  await s.moveMessages([ids.p1, ids.s1], "inbox"); // here
  for (const [folder, id] of [["Junk", "p2"], ["Shop", "s2"]]) imap.move(folder, imap.folders.get(folder).mails.find((m) => m.raw.includes(`Subject: ${id}`)).uid, "INBOX"); // on a phone
  await s.syncAccount("acc_1", { all: true }); await s.syncAccount("acc_1", { all: true });
  const next = await again(home, s); await next.syncAccount("acc_1", { all: true });
  assert.deepEqual([subjects(imap, "INBOX").sort(), await view(next, { virtualFolder: "inbox" })], [["p1", "p2", "s1", "s2"], ["p1", "p2", "s1", "s2"]]);
}));

for (const cut of [{ dropOn: "UID MOVE" }, { dropAfter: "UID MOVE" }, { dropOn: "UID STORE" }, { dropAfter: "UID STORE" }]) {
  test(`M14 and M15: the connection breaks (${JSON.stringify(cut)}): every mail is there once, and in its place after the next checks`, () => withImap(async (home, imap, s) => {
    await s.blockSender({ address: "pest@example.test" });
    await s.saveRule({ match: { from: "shop" }, move: shop(s), star: true });
    imap.put("INBOX", from("pest", "p")); imap.put("INBOX", from("shop", "s")); imap.put("INBOX", from("ann", "a"));
    Object.assign(imap.plan, cut);
    await s.syncAccount("acc_1").catch(() => {});
    assert.deepEqual(everywhere(imap), ["a", "p", "s"]);
    const next = await again(home, s);
    for (let i = 0; i < 3; i++) { next.sync.unreachable.clear(); await next.syncAccount("acc_1", { all: true }).catch(() => {}); }
    assert.deepEqual([subjects(imap, "INBOX"), subjects(imap, "Junk"), subjects(imap, "Shop")], [["a"], ["p"], ["s"]]);
    assert.deepEqual([await view(next, { virtualFolder: "inbox" }), await view(next, { virtualFolder: "spam" }), await view(next, { folderId: shop(next) })], [["a"], ["p"], ["s"]]);
  }));
}
