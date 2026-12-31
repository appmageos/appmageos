// A mail with a time of its own (Mail usage.md W17), with the real service, database and a local mail server.
import { test } from "node:test";
import assert from "node:assert/strict";
import { withMail } from "./helpers/mail-service.js";
import { fakeSmtp } from "./helpers/fake-smtp.js";

const HOUR = 3_600_000;
const letter = { accountId: "acc_1", to: ["ada@example.test"], subject: "Later", bodyText: "Hello" };
const withSmtp = (run) => withMail(async (home) => {
  const smtp = await fakeSmtp();
  try { home.useSmtp(smtp); await run(home, smtp, await home.start()); } finally { await smtp.close(); }
});
/** The Outbox as it is that many hours from now. */
const at = async (s, hours, run) => { const { now } = s.outbox; s.outbox.now = () => Date.now() + hours * HOUR; try { return await run(); } finally { s.outbox.now = now; } };
const inHours = (hours) => new Date(Date.now() + hours * HOUR).toISOString();

test("W17: it waits for its time, also when the connection comes back and with Send all, and then goes once", () => withSmtp(async (home, smtp, s) => {
  const time = inHours(3), res = await s.sendMail({ ...letter, sendAt: time });
  assert.deepEqual([res.success, res.queued, res.sendAt], [false, true, time]);
  const [item] = await s.getOutboxMessages();
  assert.deepEqual([item.status, item.reason.code, item.reason.values.time], ["waiting", "LATER", time]);
  await s.outbox.flush({ now: true });
  await s.outbox.flush();
  await s.retryOutbox();
  assert.equal(smtp.taken.length, 0);
  await at(s, 3.1, () => s.outbox.flush());
  assert.equal(smtp.taken.length, 1);
  await at(s, 3.2, () => s.outbox.flush({ now: true }));
  assert.deepEqual([smtp.taken.length, (await s.getOutboxMessages()).length, (await home.sent(s)).length], [1, 0, 1]);
}));

test("W17: after a restart it still has its time; a little late it goes, a day late the person is asked, once", () => withSmtp(async (home, smtp, s) => {
  await s.sendMail({ ...letter, sendAt: inHours(2) });
  await s.sendMail({ ...letter, subject: "Tonight", sendAt: inHours(20) });
  await s.storage.close();
  const next = await home.start();
  await next.outbox.flush({ now: true });
  assert.equal(smtp.taken.length, 0);
  await at(next, 13, () => next.outbox.flush());
  assert.equal(smtp.taken.length, 1, "11 hours late");
  await at(next, 40, async () => { await next.outbox.flush({ now: true }); await next.outbox.flush(); });
  await new Promise((done) => setTimeout(done, 20));
  const [item] = await next.getOutboxMessages();
  assert.deepEqual([smtp.taken.length, item.status, item.reason.code, home.notices.length], [1, "failed", "LATE", 1]);
  assert.doesNotMatch(home.notices[0].text, /\{|T\d\d:/u);
  await next.retryOutbox({ id: item.id });
  assert.equal(smtp.taken.length, 2, "Send Now");
}));

test("W17: Send Now sends it, Edit takes it back, and the time is not in the draft any more", () => withSmtp(async (home, smtp, s) => {
  const first = await s.sendMail({ ...letter, sendAt: inHours(5) });
  await s.retryOutbox({ id: first.outboxId });
  assert.equal(smtp.taken.length, 1);
  const second = await s.sendMail({ ...letter, subject: "Other", sendAt: inHours(5) });
  const { draftId } = await s.editOutboxMessage(second.outboxId);
  assert.equal((await s.getMessage(draftId)).subject, "Other");
  await at(s, 6, () => s.outbox.flush());
  assert.equal(smtp.taken.length, 1);
}));

test("W17: a time that has passed, is far away or is no time is refused, and nothing is sent or kept", () => withSmtp(async (home, smtp, s) => {
  for (const sendAt of [inHours(-1), inHours(24 * 400), "soon"]) await assert.rejects(s.sendMail({ ...letter, sendAt }), { code: "MAIL_SEND_TIME" });
  assert.deepEqual([smtp.taken.length, (await s.getOutboxMessages()).length], [0, 0]);
}));

test("W17: version 0.3.0 does not send it before its time: it only sends the status 'pending'", () => withSmtp(async (home, smtp, s) => {
  await s.sendMail({ ...letter, sendAt: inHours(5) });
  assert.deepEqual(await s.storage.sqliteDb.all("SELECT id FROM mail_outbox WHERE status = 'pending'"), []);
}));

test("W17: a mail whose time has come does not wait for an account that is slow to answer", () => withSmtp(async (home, smtp, s) => {
  await s.sendMail({ ...letter, sendAt: inHours(1) });
  let answer; s.syncAccount = () => new Promise((done) => { answer = () => done({ success: true }); });
  const first = s.syncAllAccounts();
  await new Promise((done) => setTimeout(done, 50));
  await at(s, 2, async () => {
    assert.equal((await s.syncAllAccounts()).status, "already_syncing");
    for (let i = 0; i < 100 && !smtp.taken.length; i++) await new Promise((done) => setTimeout(done, 20));
    assert.equal(smtp.taken.length, 1);
    answer(); await first;
  });
  assert.equal(smtp.taken.length, 1);
}));
